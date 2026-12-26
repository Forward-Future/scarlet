import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject, type Note } from "@scarlet/timeline";
import { REVIEW_TASK_ID, type Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { proposeChange } from "./changes.js";
import { createSkill } from "./skills.js";
import { continuationChoice, handOffTypes } from "./taskModels.js";
import { completeTask, saveTask } from "./tasks.js";

let app: ScarletApp;
let directory: string;
let projectId: string;
let pictures: string;
const chat = { agent: "claude", model: "chat", effort: "low", serviceTier: "fast" } as const;
const lead = { agent: "codex", model: "picture", effort: "high" };
const graphics = { id: "motion-graphics", name: "Motion graphics", description: "", model: "codex:picture", effort: "high" };
const reviewer = { id: REVIEW_TASK_ID, name: "Review", description: "", model: "gemini:reviewer", effort: "medium" };

function skill(name: string, header: string, enabled = true) {
  return createSkill(app.ctx, null, { name, enabled, content: `---\nname: ${name}\n${header}\n---\nFollow the editor’s brief.` }).id;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-skill-lead-"));
  app = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty"), env: {}, log: () => {} });
  const { ctx } = app;
  projectId = ctx.repos.projects.insert(createProject("Interview", {}, chat)).id;
  ctx.repos.hosts.put({ id: "host", userId: "editor", name: "Desktop", platform: "test", online: true,
    lastSeenAt: new Date().toISOString(), agents: [
      { id: "claude", installed: true, model: "chat" },
      { id: "codex", installed: true, model: "picture",
        modelOptions: { picture: { efforts: [{ id: "low" }, { id: "high" }], defaultEffort: "low", speeds: [] } } },
      { id: "gemini", installed: true, model: "reviewer",
        modelOptions: { reviewer: { efforts: [{ id: "medium" }], speeds: [] } } },
    ] });
  ctx.repos.settings.update({ taskModels: [graphics, reviewer], watching: "off" });
  pictures = skill("my-pictures", "lead-task: motion-graphics");
});

afterEach(async () => {
  await app.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

async function post(path: string, body: unknown, status = 201) {
  const response = await app.app.request(`/api/projects/${projectId}/${path}`, {
    method: "POST", body: JSON.stringify(body),
    headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" },
  });
  expect(response.status, await response.clone().text()).toBe(status);
  return await response.json() as { task: Task; note?: Note };
}

async function edit(instruction: string, context: Task["context"]) {
  return (await post("tasks", { kind: "edit", ...chat, fast: true, instruction, context })).task;
}

it("runs the full selected pass on its lead, keeps the project choice and leaves review to the lead", async () => {
  const { ctx } = app;
  const task = await edit("/my-pictures Add B-roll.", { skillIds: [pictures] });
  expect(task).toMatchObject({ ...lead, kind: "edit", context: { skillIds: [pictures] } });
  expect([task.fast, task.serviceTier]).toEqual([undefined, undefined]);
  expect(handOffTypes(ctx, task)).toEqual([]);
  expect(ctx.repos.projects.get(projectId)?.chatModel).toEqual(chat);

  // Finish a real timeline edit without launching a host or rendering footage.
  saveTask(ctx, { ...task, state: "running" });
  ctx.repos.projects.putMedia(projectId, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 10 }, "ready");
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Show the demo", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "demo", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 10 } }],
    timelineEdits: [{ label: "Demo", range: { start: 0, end: 10 } }],
  });
  ctx.db.transaction(() => completeTask(ctx, ctx.repos.tasks.get(task.id)!, { state: "done", summary: "Added the demo." }), "immediate")();
  expect(ctx.repos.tasks.select("kind = 'watch_review_check'")).toEqual([]);
  expect(ctx.repos.tasks.get(task.id)).toMatchObject(lead);
  expect(await edit("Make the demo a little shorter.", {})).toMatchObject(chat);
});

it("allows a title when pause tightening is optional and protects an explicit pauses-only request", async () => {
  const { ctx } = app;
  const titles = createSkill(ctx, null, { name: "titles", content:
    "---\nname: titles\nlead-task: motion-graphics\non-request: tighten-pauses-here\n---\nAdd a title. Only on request, /tighten-pauses-here." });
  const task = await edit("/titles", { skillIds: [titles.id] });
  expect(task).toMatchObject({ ...lead, context: { dialogueOperation: "none" } });
  ctx.repos.projects.putMedia(projectId, { id: "card", name: "card.png", path: "card.png", kind: "image", duration: 5 }, "ready");
  const saveTitle = (request: Task) => {
    saveTask(ctx, { ...request, state: "running" });
    return proposeChange(ctx, localUser(ctx), projectId, {
      taskId: request.id, intent: "requested", description: "Title", skipRender: true,
      ops: [{ op: "addClip", trackId: "v1", clip: { id: "title", kind: "media", mediaId: "card", timelineIn: 0, sourceIn: 0, sourceOut: 4 } }],
      timelineEdits: [{ label: "Title", range: { start: 0, end: 4 } }],
    });
  };
  const local = await edit("/tighten-pauses-here", {});
  expect(() => saveTitle(local)).toThrow(/only tightens local pauses/);
  expect(saveTitle(task).change.state).toBe("approved");
});

it("assigns a marked passage and its note to the same lead without carrying over chat speed", async () => {
  const { task, note } = await post("notes", { text: "Use /my-pictures here.", skillIds: [pictures], time: 3, end: 9,
    assignTo: "claude:chat", effort: chat.effort, serviceTier: chat.serviceTier, allowUnavailableHelpers: true });
  expect(task).toMatchObject({ ...lead, kind: "note", context: { time: 3, end: 9, noteIds: [note!.id], allowUnavailableHelpers: true } });
  expect([task.fast, task.serviceTier]).toEqual([undefined, undefined]);
  expect(note?.assignedTo).toBe("codex:picture");
  expect(app.ctx.repos.projects.get(projectId)?.chatModel).toEqual(chat);
});

it("requires a current explicit selection and never inherits a lead from guides or history", async () => {
  const guide = skill("guide", "runs: motion-graphics");
  const disabled = skill("disabled", "lead-task: motion-graphics", false);
  const wrapper = skill("wrapper", "extends: my-pictures");
  expect(await edit("/my-pictures", {})).toMatchObject(chat);
  expect(await edit("/my-pictures", { skillIds: [guide] })).toMatchObject(chat);
  expect(await edit("/guide", { skillIds: [guide] })).toMatchObject(chat);
  expect(await edit("/wrapper", { skillIds: [wrapper] })).toMatchObject(chat);
  expect(await edit("/disabled", { skillIds: [disabled] })).toMatchObject(chat);
  expect(await edit("Adjust the lighting.", {})).toMatchObject(chat);
  expect(await edit("Make a visual pass.", { skillIds: [guide, pictures] })).toMatchObject(lead);
  expect(await edit("Earlier: /my-pictures", { skillIds: [pictures], message: "Undo" })).toMatchObject(chat);
});

it("leaves existing conversations, evidence collection, spawned edits and dialogue on the requested model", async () => {
  const prior = await edit("Start a conversation.", {});
  const selected = { skillIds: [pictures] };
  expect(await edit("/my-pictures", { ...selected, threadId: prior.id })).toMatchObject(chat);
  expect(await edit("/my-pictures", { ...selected, evidenceOnly: true })).toMatchObject(chat);
  expect(await edit("/my-pictures", { ...selected, spawnedFromTaskId: prior.id })).toMatchObject(chat);
  expect(await edit("/my-pictures /dialogue-pass", selected)).toMatchObject({ ...chat, context: { dialogueOperation: "first-cut" } });
});

it("keeps the original choice when two selected skills name different leads or the task model is set to same", async () => {
  const titles = skill("my-titles", "lead-task: titles");
  const other = { id: "titles", name: "Titles", description: "", model: "gemini:reviewer" };
  app.ctx.repos.settings.update({ taskModels: [graphics, other] });
  expect(await edit("/my-pictures /my-titles", { skillIds: [pictures, titles] })).toMatchObject(chat);
  app.ctx.repos.settings.update({ taskModels: [{ ...graphics, model: "same" }] });
  expect(await edit("/my-pictures", { skillIds: [pictures] })).toMatchObject(chat);
});

it("keeps the lead when the picker is unchanged and preserves a deliberate switch", async () => {
  const task = await edit("/my-pictures", { skillIds: [pictures] });
  expect(continuationChoice(task, chat)).toEqual({});
  const changed = { ...chat, effort: "medium" };
  expect(continuationChoice(task, changed)).toEqual(changed);
});

it("restores the full original choice when the editor removes the command before the pass starts", async () => {
  const task = await edit("/my-pictures", { skillIds: [pictures] });
  expect(task).toMatchObject(lead);
  const path = `tasks/${task.id}/reword`;
  const { task: plain } = await post(path, { text: "Check the timing." }, 200);
  expect(plain).toMatchObject({ ...chat, fast: true, id: task.id });
  expect(plain.context.projectChoiceAtDispatch).toBeUndefined();
  const { task: routed } = await post(path, { text: "Run /my-pictures instead.", skillIds: [pictures] }, 200);
  expect(routed).toMatchObject({ ...lead, id: task.id });
  expect([routed.fast, routed.serviceTier]).toEqual([undefined, undefined]);
});
