import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentHost, threadEditList, threadRevision, type Task } from "@scarlet/shared";
import { createProject, makeMediaClip } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { localUser } from "../auth.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { keepEdits, proposeChange } from "./changes.js";
import { editorImportsSince } from "./importedFootage.js";
import { ingestMedia } from "./ingest.js";
import { taskPrompt } from "./taskPrompts.js";
import { claimTask } from "./taskQueue.js";
import { completeTask, createTask } from "./tasks.js";

let dir: string, ctx: Ctx, projectId: string, task: Task;
const host = AgentHost.parse({ id: "host", userId: "user", name: "test", platform: "test", agents: [{ id: "claude", installed: true }], online: true });
const author = { type: "agent", id: "claude", name: "Claude Code" } as const;
const followUps = () => ctx.repos.tasks.select("project_id = ? AND kind = 'edit' AND id != ?", [projectId, task.id]);
const complete = (run = task) => completeTask(ctx, ctx.repos.tasks.get(run.id)!, { state: "done" });
const mark = (missingMedia = true) => proposeChange(ctx, localUser(ctx), projectId, {
  author, taskId: task.id, intent: "requested", description: "Waiting for the opening", skipRender: true,
  ops: [{ op: "addMarker", marker: { id: "opening", time: 0, kind: "todo", text: "Add the opening shot.", resolved: false, missingMedia } }],
}).change;
async function add(name: string, by: "human" | "agent" = "human", taskId?: string) {
  const path = join(dir, name);
  await writeFile(path, "fixture");
  const file = await ingestMedia(ctx, { id: projectId }, { type: "path", path, hash: name }, {
    name, by: { by, createdAt: now(), taskId },
    transcription: { provider: undefined, revision: 0, signal: new AbortController().signal },
  });
  await vi.waitFor(() => expect(ctx.repos.projects.getMedia(file.id)?.status).toBe("ready"));
  return file.id;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-arrivals-"));
  ctx = createApp({ dataDir: join(dir, "library"), env: {}, log() {} }).ctx;
  projectId = ctx.repos.projects.insert(createProject("Interview")).id;
  vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ kind: "image", duration: 0, hasAudio: false });
  const edit = createTask(ctx, { projectId, kind: "edit", agent: "claude", instruction: "Build the opening",
    createdBy: { type: "human", name: "Editor" }, wordsRead: true });
  task = claimTask(ctx, host, edit.id)!;
});
afterEach(async () => {
  await ctx.close();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it("reports only the editor's ready imports and picks up a missing file named after the import, once", async () => {
  await add("render.png", "agent");
  await add("attachment.png", "human", task.id);
  const id = await add("opening.png");
  expect(editorImportsSince(ctx, projectId, task.startedAt!)).toEqual([{ id, name: "opening.png", kind: "image", duration: 0 }]);
  expect(editorImportsSince(ctx, "another", task.startedAt!)).toEqual([]);
  mark();
  expect(followUps()).toHaveLength(0);
  complete();
  expect(followUps()).toHaveLength(1);
  const next = claimTask(ctx, host, followUps()[0]!.id)!;
  expect(next.context).toMatchObject({ threadId: task.id, mediaFollowUp: { mediaIds: [id], markerIds: ["opening"] } });
  expect(next.context.doubleCheck).toBeUndefined();
  const prompt = taskPrompt(ctx, next).instruction;
  expect(prompt).toContain("Build the opening");
  expect(prompt).toContain("Add the opening shot.");
  expect(prompt).toContain("opening.png");
  expect(next.context.asked).not.toContain("render.png");
  await add("generated.png", "agent", next.id);
  complete(next);
  expect(followUps()).toHaveLength(1);
});

it("groups late imports in one follow-up and drops it when the editor settles the To do before it starts", async () => {
  const change = mark();
  complete();
  await add("render.png", "agent");
  expect(followUps()).toHaveLength(0);
  const first = await add("a.png"), second = await add("b.png");
  expect(followUps()).toHaveLength(1);
  const next = followUps()[0]!;
  expect(next.context.mediaFollowUp?.mediaIds).toEqual([first, second]);
  keepEdits(ctx, projectId, { threadId: task.id, edits: [{ changeId: change.id, spot: 0 }] });
  expect(claimTask(ctx, host, next.id)).toBeNull();
  expect(ctx.repos.tasks.get(next.id)?.state).toBe("cancelled");
});

it("leaves ordinary decisions alone", async () => {
  mark(false);
  complete();
  await add("a.png");
  expect(followUps()).toHaveLength(0);
});

it("does not revisit footage the active edit already handled", async () => {
  mark();
  await add("opening.png");
  proposeChange(ctx, localUser(ctx), projectId, {
    author, taskId: task.id, intent: "requested", description: "Filled the opening", skipRender: true,
    ops: [{ op: "updateMarker", markerId: "opening", patch: { resolved: true } }],
  });
  complete();
  await add("another.png");
  expect(followUps()).toHaveLength(0);
});

it("allows the scoped continuation to place the import in the working video and resolve its To do", async () => {
  const change = mark();
  complete();
  const id = await add("opening.png");
  const next = claimTask(ctx, host, followUps()[0]!.id)!;
  expect(next.createdBy.type).toBe("scarlet");
  const resolve = { op: "updateMarker", markerId: "opening", patch: { resolved: true } } as const;
  const check = "Is opening.png the opening shot you meant?";
  const save = (file: string, review = true, start = 0) => proposeChange(ctx, localUser(ctx), projectId, {
    author, taskId: next.id, intent: "requested", description: "Added the opening", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: makeMediaClip(file, 0, 3, 0, { id: "first" }) }, resolve],
    timelineEdits: [{ label: "Opening", check: review ? check : undefined, range: { start, end: start + 3 }, replaces: { changeId: change.id, spot: 0 } }],
  });
  expect(() => save("different")).toThrow("Leave the To do open");
  expect(() => save(id, true, 4)).toThrow("at the named edit");
  expect(() => save(id, false)).toThrow("Needs review");
  const placed = save(id).change;
  expect(placed.state).toBe("approved");
  complete(next);
  const edits = threadEditList(ctx.repos.projects.threads(projectId)[0]!);
  expect(edits).toHaveLength(1);
  expect(edits[0]).toMatchObject({ changeId: placed.id, check });
  expect(edits[0]?.marker).toBeFalsy();
  const head = ctx.repos.projects.header(projectId)!.head!;
  const timeline = ctx.repos.versions.get(projectId, head)!.timeline;
  expect(timeline.markers[0]?.resolved).toBe(true);
  expect(timeline.tracks[0]?.clips[0]).toMatchObject({ mediaId: id });
  await add("another.png");
  expect(followUps()).toHaveLength(1);
});

it("honors a decision that arrived after the automatic follow-up started", async () => {
  const change = mark();
  complete();
  const id = await add("opening.png");
  const next = claimTask(ctx, host, followUps()[0]!.id)!;
  keepEdits(ctx, projectId, { threadId: task.id, edits: [{ changeId: change.id, spot: 0 }] });
  expect(() => proposeChange(ctx, localUser(ctx), projectId, {
    author, taskId: next.id, intent: "requested", description: "Added the opening", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: makeMediaClip(id, 0, 3, 0, { id: "first" }) },
      { op: "updateMarker", markerId: "opening", patch: { resolved: true } }],
  })).toThrow("request changed");
});

it("leaves a filed conversation alone and drops a follow-up if its only new file has gone", async () => {
  mark();
  complete();
  const thread = ctx.repos.projects.threads(projectId)[0]!;
  ctx.repos.projects.saveCompletedThreads(projectId, { [thread.id]: threadRevision(thread) });
  await add("filed.png");
  expect(followUps()).toHaveLength(0);
  ctx.repos.projects.saveCompletedThreads(projectId, {});
  const id = await add("removed.png");
  const next = followUps()[0]!;
  ctx.repos.projects.removeMedia(id);
  expect(claimTask(ctx, host, next.id)).toBeNull();
  expect(ctx.repos.tasks.get(next.id)?.state).toBe("cancelled");
});

it("keeps each file and its matching open To do in the same save, even when another file arrives during the follow-up", async () => {
  mark();
  const second = proposeChange(ctx, localUser(ctx), projectId, {
    author, taskId: task.id, intent: "requested", description: "Waiting for the closing", skipRender: true,
    ops: [{ op: "addMarker", marker: { id: "closing", time: 0, kind: "todo", text: "Add the closing shot.", resolved: false, missingMedia: true } }],
  }).change;
  complete();
  await add("first.png");
  const next = claimTask(ctx, host, followUps()[0]!.id)!;
  expect(next.context.mediaFollowUp?.markerIds.sort()).toEqual(["closing", "opening"]);
  const id = await add("closing.png");
  expect(followUps()).toHaveLength(1);
  const change = proposeChange(ctx, localUser(ctx), projectId, {
    author, taskId: next.id, intent: "requested", description: "Closing shot", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: makeMediaClip(id, 0, 3, 0, { id: "closing-shot" }) },
      { op: "updateMarker", markerId: "closing", patch: { resolved: true } }],
    timelineEdits: [{ label: "Closing", check: "Is closing.png the right closing shot?", range: { start: 0, end: 3 }, replaces: { changeId: second.id, spot: 0 } }],
  });
  expect(change.change.state).toBe("approved");
  complete(next);
  expect(followUps()).toHaveLength(1);
});
