import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject } from "@scarlet/timeline";
import type { AgentHost, Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import type { Ctx } from "../context.js";
import { claimTask } from "./taskQueue.js";
import { interruptTask, resumeProjectEditing } from "./taskRecovery.js";
import { taskPrompt } from "./taskPrompts.js";
import { appendTaskEvent, cancelTask, completeTask, createTask, rewordTask } from "./tasks.js";

let dataDir: string;
let workspace: ScarletApp;
let ctx: Ctx;
let projectId: string;
const host: AgentHost = { id: "host", name: "Test", userId: "user", platform: "test", online: true, agents: [{ id: "claude", installed: true, models: ["opus"] }] };
const editor = { type: "human", name: "Editor" } as const;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-layer-check-"));
  workspace = createApp({ dataDir, env: {}, log: () => {} });
  ({ ctx } = workspace);
  projectId = ctx.repos.projects.insert(createProject("Interview")).id;
});
afterEach(async () => {
  await ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

const ask = (instruction: string, context: Task["context"] = {}) =>
  createTask(ctx, { projectId, kind: "edit", agent: "claude", model: "opus", instruction, context, createdBy: editor });
const checks = () => ctx.repos.tasks.select("kind = 'layer_check'", [], "rowid");
const checkOf = (asked: Task) => checks().filter(c => c.context.checksTaskId === asked.id).at(-1)!;
/** The next request a free request slot takes, and no check. */
const next = () => claimTask(ctx, host, undefined, ["claude"], undefined, []);
/** Two requests in line with an agent free for the second: what has them read. */
const pair = (one: string, two: string) => {
  const asked = [ask(one), ask(two)] as const;
  expect(next()?.id).toBe(asked[0].id);
  expect(next()).toBeNull();
  return asked;
};
const answer = (asked: Task, summary: string) => {
  const check = claimTask(ctx, host, checkOf(asked).id)!;
  return completeTask(ctx, check, { state: "done", summary });
};
const layersOf = (asked: Task) => ctx.repos.tasks.get(asked.id)!.context.layers;

it("claims a distant request while final review fixes a different part and an earlier edit waits", () => {
  const version = "reviewed";
  const repair = createTask(ctx, {
    projectId, kind: "edit", agent: "claude", model: "opus", createdBy: { type: "scarlet", name: "Scarlet" },
    instruction: "Fix problems found in final review",
    context: { layers: ["footage"], reviewRepair: { reviewId: "review", version, asked: "Review the edit",
      answers: [], findings: [{ start: 81, end: 91, check: "Check the montage" }] } },
  });
  expect(next()?.id).toBe(repair.id);
  ask("Extend the montage", { version, time: 82 });
  const far = ask("Adjust the title", { version, time: 151 });
  expect(next()?.id).toBe(far.id);
  expect(next()).toBeNull();
  expect(checks()).toEqual([]);
});

it("starts a request beside another once each is read and they change different parts", () => {
  const captions = ask("Add captions");
  expect(next()?.id).toBe(captions.id);
  // One request alone has nothing to run beside.
  expect(checks()).toEqual([]);

  const music = ask("Add some quiet music");
  // With no agent free to start it, there is nothing to read it for.
  expect(claimTask(ctx, host, undefined, [], undefined, [])).toBeNull();
  expect(checks()).toEqual([]);
  expect(next()).toBeNull();
  expect(checks().map(c => [c.context.checksTaskId, c.agent, c.model, c.state])).toEqual([
    [captions.id, "claude", "opus", "queued"], [music.id, "claude", "opus", "queued"],
  ]);
  expect(next()).toBeNull();
  expect(checks()).toHaveLength(2);
  answer(captions, "captions");
  expect(next()).toBeNull();
  answer(music, "`sound`");
  expect(layersOf(music)).toEqual(["sound"]);
  expect(next()?.id).toBe(music.id);

  // The next one needs only its own words read.
  const titles = ask("Add a title and bring its whoosh in");
  expect(next()).toBeNull();
  expect(checks()).toHaveLength(3);
  answer(titles, "graphics, sound");
  expect(next()).toBeNull();
});

it("hands a waiting host the check its own claim started", () => {
  ctx.repos.settings.update({ learningChecks: false });
  const captions = ask("Add captions");
  ask("Add music");
  expect(next()?.id).toBe(captions.id);
  expect(claimTask(ctx, host, undefined, ["claude"], undefined, ["claude"])?.kind).toBe("layer_check");
});

it("keeps a request's turn when its check can't tell, or it may change the footage", () => {
  const [captions, punchier] = pair("Add captions", "Make it punchier");
  answer(captions, "captions");
  answer(punchier, "It depends on the video, but probably sound.");
  expect(layersOf(punchier)).toEqual([]);
  expect(next()).toBeNull();
  // Neither is read again as more requests arrive, nor is a request that cuts dialogue.
  ask("Tighten it", { dialogueOperation: "first-cut" });
  expect(next()).toBeNull();
  expect(checks()).toHaveLength(2);
});

it("reads only requests another could run beside", () => {
  const first = ask("Add captions");
  ask("Bigger", { threadId: first.id });
  ask("Cut this", { time: 12, end: 14 });
  ask("Add music", { branch: "Short" });
  ask("Cut the pauses", { dialogueOperation: "local-pauses" });
  for (let i = 0; i < 4; i++) next();
  expect(checks()).toEqual([]);
});

it("reads a reworded request again and drops the check of one that is over", () => {
  const [captions, music] = pair("Add captions", "Add music");
  answer(music, "sound");
  rewordTask(ctx, { id: "user", name: "Editor" } as never, ctx.repos.tasks.get(music.id)!, "Cut the first minute");
  expect(layersOf(music)).toBeUndefined();
  expect(next()).toBeNull();
  expect(checkOf(music).state).toBe("queued");
  cancelTask(ctx, ctx.repos.tasks.get(music.id)!);
  expect(checkOf(music).state).toBe("cancelled");
  completeTask(ctx, ctx.repos.tasks.get(captions.id)!, { state: "done" });
  expect(checkOf(captions).state).toBe("cancelled");
});

it.each(["whole", "asking spot", "queued spot"])("checks a new request behind a question and rechecks admission on answer (%s)", kind => {
  ctx.repos.settings.update({ learningChecks: false });
  const captions = ask("Add captions", kind === "asking spot" ? { time: 12 } : {});
  appendTaskEvent(ctx, next()!, { type: "question", text: "Add the sound effect too?" });
  const music = ask("Add music", kind === "queued spot" ? { time: 20 } : {});
  expect(next()).toBeNull();
  expect(checks().map(c => c.context.checksTaskId).sort()).toEqual([captions.id, music.id].sort());
  answer(captions, "captions");
  expect(next()).toBeNull();
  answer(music, "sound");
  const mixing = next()!;
  expect(mixing.id).toBe(music.id);
  const waiting = ctx.repos.tasks.get(captions.id)!;
  expect(waiting.state).toBe("waiting_for_user");
  appendTaskEvent(ctx, waiting, { type: "answer", text: "Yes" });
  expect(layersOf(captions)).toEqual([]);
  expect(next()).toBeNull();
  expect(checks()).toHaveLength(2);
  completeTask(ctx, mixing, { state: "done" });
  expect(next()?.id).toBe(captions.id);
});

it("cancels a spot's unfinished layer check on answer and never reuses its original words", () => {
  const spot = ask("Add captions here", { time: 12 });
  appendTaskEvent(ctx, next()!, { type: "question", text: "Add sound too?" });
  const music = ask("Add music");
  expect(next()).toBeNull();
  const checking = claimTask(ctx, host, checkOf(spot).id)!;
  appendTaskEvent(ctx, ctx.repos.tasks.get(spot.id)!, { type: "answer", text: "Yes" });
  expect(ctx.repos.tasks.get(checking.id)?.state).toBe("cancelled");
  expect(layersOf(spot)).toEqual([]);
  answer(music, "sound");
  expect(next()?.id).toBe(spot.id);
  expect(next()).toBeNull();
  expect(checks()).toHaveLength(2);
});

it("keeps a paused project idle and a question blocking uncertain or conflicting requests", () => {
  const first = ask("Add captions");
  appendTaskEvent(ctx, next()!, { type: "question", text: "Which language?" });
  const other = ask("Style the captions");
  const unknown = ask("Polish the intro");
  ctx.db.prepare("UPDATE projects SET editing_paused = 1 WHERE id = ?").run(projectId);
  expect(next()).toBeNull();
  expect(checks()).toHaveLength(0);
  ctx.db.prepare("UPDATE projects SET editing_paused = 0 WHERE id = ?").run(projectId);
  expect(next()).toBeNull();
  answer(first, "captions");
  answer(other, "captions");
  answer(unknown, "Maybe sound");
  expect(next()).toBeNull();
  expect(checks()).toHaveLength(3);
});

it("does not resume an answered request beside a whole-video edit based only on its original words", () => {
  const [captions, music] = pair("Add captions", "Mix the music");
  answer(captions, "captions");
  answer(music, "sound");
  const mixing = next()!;
  expect(mixing.id).toBe(music.id);
  const waiting = appendTaskEvent(ctx, ctx.repos.tasks.get(captions.id)!, { type: "question", text: "Add sound effects too?" }).task;
  appendTaskEvent(ctx, waiting, { type: "answer", text: "Yes" });
  expect(next()).toBeNull();
  expect(checks()).toHaveLength(2);
  // An unrelated local edit is still free to run.
  const spot = ask("Zoom here", { time: 55 });
  expect(next()?.id).toBe(spot.id);
  completeTask(ctx, mixing, { state: "done" });
  expect(next()?.id).toBe(captions.id);
});

it("cancels an unfinished check when the editor answers and does not repeat it on the original words", () => {
  const [first, other] = pair("Add captions", "Add music");
  const checking = claimTask(ctx, host, checkOf(first).id)!;
  const waiting = appendTaskEvent(ctx, ctx.repos.tasks.get(first.id)!, { type: "question", text: "Use the theme music too?" }).task;
  appendTaskEvent(ctx, waiting, { type: "answer", text: "Yes" });
  expect(ctx.repos.tasks.get(checking.id)?.state).toBe("cancelled");
  expect(layersOf(first)).toEqual([]);
  answer(other, "sound");
  expect(next()?.id).toBe(first.id);
  expect(next()).toBeNull();
  expect(checks()).toHaveLength(2);
});

it("keeps a known footage change exclusive after an answer", () => {
  const first = ask("Reorder the scenes", { layers: ["footage"] });
  const waiting = appendTaskEvent(ctx, next()!, { type: "question", text: "Start outside?" }).task;
  appendTaskEvent(ctx, waiting, { type: "answer", text: "Yes" });
  expect(next()?.id).toBe(first.id);
  ask("Zoom here", { time: 55 });
  expect(next()).toBeNull();
});

it("holds the checks with the requests while editing is paused", () => {
  pair("Add captions", "Add music");
  ctx.db.prepare("UPDATE projects SET editing_paused = 1 WHERE id = ?").run(projectId);
  expect(claimTask(ctx, host, undefined, [], undefined, ["claude"])).toBeNull();
});

it("reads a request again when Scarlet quit before its check answered, and not when the check itself was lost", () => {
  const [captions] = pair("Add captions", "Add music");
  interruptTask(ctx, claimTask(ctx, host, checkOf(captions).id)!.id);
  expect(layersOf(captions)).toBeUndefined();
  next();
  expect(checks().map(c => c.context.checksTaskId === captions.id)).toEqual([true, false, true]);
  interruptTask(ctx, claimTask(ctx, host, checkOf(captions).id)!.id, undefined, false);
  expect(layersOf(captions)).toEqual([]);
  next();
  expect(checks()).toHaveLength(3);
});

it("tells a check the request's words and the skills it names, and nothing it could edit", () => {
  const skill = ctx.repos.skills.put({ id: "skl_polish", name: "polish", description: "Captions, music and a colour look", content: "# Polish", scope: "team", ownerId: null, projectId: null, agents: [], enabled: true, version: 1 });
  const asked = ask("/polish but keep it calm", { skillIds: [skill.id] });
  ask("Add a title");
  next(); next();
  const { systemPrompt, instruction } = taskPrompt(ctx, checkOf(asked), {});
  expect(systemPrompt).toContain("You are sorting one request");
  expect(instruction).toContain("/polish but keep it calm");
  expect(instruction).toContain("Captions, music and a colour look");
  expect(instruction).not.toContain("Add a title");
});

it("isn’t a request anyone can send, and stays out of the conversation", async () => {
  pair("Add captions", "Add music");
  const call = (method: string, body?: object) => workspace.app.request(`/api/projects/${projectId}/tasks`, {
    method, headers: { authorization: `Bearer ${accessToken(ctx)}`, "content-type": "application/json" }, body: body && JSON.stringify(body),
  });
  expect((await call("POST", { agent: "claude", kind: "layer_check", instruction: "x" })).status).toBe(400);
  const listed = await (await call("GET")).json() as { tasks?: Task[] } | Task[];
  expect((Array.isArray(listed) ? listed : listed.tasks!).map(t => t.kind)).toEqual(["edit", "edit"]);
});

it("keeps pending and new layer checks off a failing model until its queue is resumed", () => {
  ctx.repos.settings.update({ learningChecks: false });
  const edits = Array.from({ length: 5 }, (_, n) => ask("Adjust title " + n));
  const other = createTask(ctx, { projectId, kind: "edit", agent: "codex", instruction: "Add captions", createdBy: editor });
  const both: AgentHost = { ...host, agents: [...host.agents, { id: "codex", installed: true }] };
  const early = createTask(ctx, { projectId, kind: "layer_check", agent: "claude", model: "opus", instruction: "Check the layer",
    context: { checksTaskId: edits[3]!.id }, createdBy: editor });
  for (const edit of edits.slice(0, 3)) {
    const task = claimTask(ctx, host, edit.id)!;
    completeTask(ctx, task, { state: "failed", error: "Couldn't launch" });
  }
  expect(ctx.repos.tasks.get(edits[3]!.id)?.heldAfterFailures).toBe(true);
  expect(claimTask(ctx, host, early.id)).toBeNull();
  expect(claimTask(ctx, both, undefined, ["codex"], undefined, ["claude"])).toBeNull();
  expect(checks().map(c => c.id)).toEqual([early.id]);
  expect(ctx.repos.tasks.get(other.id)?.heldAfterFailures).toBeUndefined();
  resumeProjectEditing(ctx, projectId, { agent: "codex" });
  expect(ctx.repos.tasks.get(early.id)?.state).toBe("cancelled");
  expect(claimTask(ctx, both, edits[3]!.id)?.agent).toBe("codex");
});
