import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveFfmpeg, runCapture } from "@scarlet/render";
import { createProject, Transform, type Change } from "@scarlet/timeline";
import type { Task, TaskAttempt } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { localUser } from "../auth.js";
import { approveChange, proposeChange } from "./changes.js";
import type { VideoMedia } from "./pictureReading.js";
import { editShowAreas, showArea } from "./showArea.js";
import { completeTask, createTask } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";

let directory: string, app: ScarletApp, projectId: string, screen: VideoMedia, task: Task;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "scarlet-late-area-"));
  app = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty"), env: {}, log: () => {} });
  const { ctx } = app;
  projectId = ctx.repos.projects.insert(createProject("Demo", { width: 320, height: 180, fps: 25 })).id;
  ctx.paths.ensureProject(projectId);
  // Only the white window in the middle half of this synthetic screen may be shown.
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=320x180:r=5:d=10",
    "-vf", "drawbox=x=80:y=0:w=160:h=180:c=white:t=fill", "-c:v", "libx264", "-threads", "1", "-g", "5",
    join(ctx.paths.media(projectId), "screen.mp4")]);
  const footage = { kind: "video" as const, path: "screen.mp4", hasAudio: false, duration: 10, fps: 5, width: 320, height: 180 };
  screen = { ...ctx.repos.projects.putMedia(projectId, { ...footage, id: "screen", name: "Screen" }, "ready"), projectId };
  ctx.repos.projects.putMedia(projectId, { ...footage, id: "camera", name: "Camera" }, "ready");
  task = createTask(ctx, { projectId, kind: "edit", agent: "codex", instruction: "Show the demo window",
    createdBy: { type: "human", name: "Editor" }, state: "running" });
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Base shot", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v1", clip: { id: "base", kind: "media", mediaId: "camera", timelineIn: 0, sourceIn: 0, sourceOut: 10 } },
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Demo", muted: false, hidden: false, clips: [] } },
    ],
    timelineEdits: [{ label: "Camera", range: { start: 0, end: 10 } }],
  });
});

afterEach(async () => {
  await app?.ctx.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const crop = (left: number) => Transform.parse({ cropLeft: left, cropRight: 0.3 });
const head = () => resolveTimeline(app.ctx, app.ctx.repos.projects.header(projectId)!);
const flags = (change: Change) => app.ctx.repos.changes.get(change.id)!.flags ?? [];
const flagged = () => app.ctx.repos.changes.select("project_id = ?", [projectId]).filter(c => c.flags?.length).map(c => c.id);

function placeDemo(left = 0.1, autoApprove = true) {
  const { ctx } = app;
  const { change } = proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Show the demo", skipRender: true, autoApprove,
    pendingAreaMedia: ["screen"],
    ops: [{ op: "addClip", trackId: "v2", clip: { id: "demo", kind: "media", mediaId: "screen",
      timelineIn: 2, sourceIn: 1, sourceOut: 5, transform: crop(left) } }],
    timelineEdits: [{ label: "Demo window", range: { start: 2, end: 6 } }],
  });
  expect(change.state).toBe(autoApprove ? "approved" : "ready");
  expect(ctx.repos.changes.get(change.id)?.pendingAreaMedia).toEqual(["screen"]);
  return change;
}

async function settle() {
  while (app.ctx.pending.size) await Promise.all([...app.ctx.pending]);
}

async function answer(attempt?: TaskAttempt) {
  await editShowAreas(app.ctx, screen, { set: [{ at: 3, area: [0.25, 0, 0.75, 1] }] }, attempt);
  await settle();
  // An unread recording would make the negative cases pass without checking the crop.
  const measured = await showArea(app.ctx, screen, { waitMs: 10_000 });
  expect(measured.done).toBe(true);
  expect(measured.areas[0]?.holds.some(([from, to]) => from <= 3 && to > 3)).toBe(true);
}

/** The request ends, and what it left is checked. */
async function finish() {
  completeTask(app.ctx, app.ctx.repos.tasks.get(task.id)!, { state: "done", summary: "Placed the demo." });
  await settle();
}

it("leaves the crop to the run that made it while it is at work, and flags what it leaves once it ends", async () => {
  const change = placeDemo();
  await answer();
  expect(flagged()).toEqual([]);
  await finish();
  expect(flagged()).toEqual([change.id]);
  expect(app.ctx.repos.changes.get(change.id)?.pendingAreaMedia).toBeUndefined();
});

it("flags only the original edit when the area arrives after the last save, without changing the video", async () => {
  const { ctx } = app;
  const look = createTask(ctx, { projectId, kind: "area_check", agent: task.agent, instruction: "Locate the window",
    context: { checksTaskId: task.id, areaCheck: { mediaId: screen.id, at: 3 } }, createdBy: task.createdBy });
  const startedAt = new Date().toISOString();
  const running = ctx.repos.tasks.put({ ...look, state: "running", startedAt });
  const change = placeDemo();
  const finished = completeTask(ctx, ctx.repos.tasks.get(task.id)!, { state: "done", summary: "Placed the demo." });
  expect(finished.state).toBe("done");
  await settle();
  const before = head();
  expect(flagged()).toEqual([]);
  expect(ctx.repos.changes.get(change.id)?.pendingAreaMedia).toEqual(["screen"]);
  await answer({ taskId: running.id, startedAt });
  expect(completeTask(ctx, running, { state: "done" }).state).toBe("done");
  expect(flagged()).toEqual([change.id]);
  expect(ctx.repos.changes.get(change.id)?.pendingAreaMedia).toBeUndefined();
  expect(flags(change)).toEqual([expect.objectContaining({
    spot: 0, taskId: task.id, check: expect.stringMatching(/crop|area/i),
    location: expect.objectContaining({ version: before.version, range: { start: 2, end: 6 } }),
  })]);
  expect(head()).toEqual(before);
  await answer();
  expect(flags(change)).toHaveLength(1);
});

it("checks an area that arrived while the edit was still waiting for approval", async () => {
  const change = placeDemo(0.1, false);
  await answer();
  expect(flagged()).toEqual([]);
  const { ctx } = app;
  const applied = approveChange(ctx, localUser(ctx), ctx.repos.changes.get(change.id)!, {});
  expect(applied.change.state).toBe("approved");
  await settle();
  await finish();
  expect(flagged()).toEqual([change.id]);
});

it.each(["safe", "corrected"] as const)("leaves a %s crop alone when the answer arrives", async kind => {
  const original = placeDemo(kind === "safe" ? 0.3 : 0.1);
  if (kind === "corrected") {
    const { ctx } = app;
    const { change } = proposeChange(ctx, localUser(ctx), projectId, {
      taskId: task.id, intent: "requested", description: "Tighten the crop", skipRender: true,
      ops: [{ op: "updateClip", clipId: "demo", patch: { transform: crop(0.3) } }],
      timelineEdits: [{ label: "Tighter crop", range: { start: 2, end: 6 } }],
    });
    expect(change.state).toBe("approved");
  }
  const before = head();
  await answer();
  await finish();
  expect(app.ctx.repos.changes.get(original.id)?.pendingAreaMedia).toBeUndefined();
  expect(flagged()).toEqual([]);
  expect(head()).toEqual(before);
});

it("keeps the warning on the original framing after moving the clip and renaming its media", async () => {
  const change = placeDemo();
  const { ctx } = app;
  const moved = proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Move the demo later", skipRender: true,
    ops: [{ op: "moveClip", clipId: "demo", timelineIn: 5 }],
    timelineEdits: [{ label: "Move demo", range: { start: 2, end: 9 } }],
  });
  expect(moved.change.state).toBe("approved");
  screen = { ...ctx.repos.projects.putMedia(projectId, { ...screen, name: "Renamed demo" }, "ready"), projectId };
  await answer();
  await finish();
  expect(flagged()).toEqual([change.id]);
  expect(flags(change)[0]?.location).toMatchObject({ version: head().version, range: { start: 5, end: 9 } });
});

it("keeps a newer area when a delayed check answers the same frame", async () => {
  const { ctx } = app;
  const look = createTask(ctx, { projectId, kind: "area_check", agent: task.agent, instruction: "Locate the window",
    context: { checksTaskId: task.id, areaCheck: { mediaId: screen.id, at: 3 } }, createdBy: task.createdBy });
  const startedAt = new Date().toISOString();
  ctx.repos.tasks.put({ ...look, createdAt: new Date(Date.now() - 10_000).toISOString(), state: "running", startedAt });
  await answer();
  await expect(editShowAreas(ctx, screen, { set: [{ at: 3, area: [0, 0, 1, 1] }] }, { taskId: look.id, startedAt }))
    .rejects.toMatchObject({ code: "area_changed" });
  const result = await showArea(ctx, screen, { waitMs: 5000 });
  expect(result.areas[0]!.area[0]).toBeCloseTo(0.25, 1);
});

it("rechecks the remaining area if another box is removed during the reading", async () => {
  const change = placeDemo();
  const { ctx } = app;
  await editShowAreas(ctx, screen, { set: [{ at: 3, area: [0.25, 0, 0.75, 1] }, { at: 9, area: [0, 0, 1, 1] }] });
  await editShowAreas(ctx, screen, { remove: [9] });
  await settle();
  await finish();
  expect(flagged()).toEqual([change.id]);
  expect(flags(change)).toHaveLength(1);
});
