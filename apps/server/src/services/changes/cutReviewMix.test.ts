import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import type { Task } from "@scarlet/shared";
import { createProject, timelineDuration, timelineFromKeepRanges, type Change, type Project, type TimelineOp } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../../app.js";
import { localUser } from "../../auth.js";
import { branchHead, createVersionBranch } from "../branches.js";
import { approveChange, proposeChange, reviseStagedCut, saveCutAssessments, saveCutChoices, submitDialogueCuts } from "../changes.js";
import { completeTask, createTask, saveTask } from "../tasks.js";
import { storeVersion } from "../timeline.js";
import { performEditAction } from "../workspaceState.js";

// A pass's calls belong to the mix it was staged on, whichever mix the editor has open.
let dataDir: string, app: ScarletApp, project: Project, first: string;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-cut-review-mix-"));
  app = createApp({ dataDir, env: {}, log: () => {} });
});
beforeEach(() => {
  project = app.ctx.repos.projects.insert(createProject("Interview"));
  app.ctx.repos.projects.putMedia(project.id, { id: "camera", name: "camera.mov", kind: "video", path: "camera.mov", duration: 60, hasAudio: true }, "ready");
  app.ctx.repos.projects.putMedia(project.id, { id: "voice", name: "voice.wav", kind: "audio", path: "voice.wav", duration: 60, hasAudio: true }, "ready");
  first = storeVersion(app.ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null }).version;
  app.ctx.repos.projects.update(project.id, { head: first });
});
afterEach(async () => {
  while (app.ctx.pending.size) await Promise.allSettled(app.ctx.pending);
  app.ctx.repos.projects.remove(project.id);
});
afterAll(async () => {
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

const ctx = () => app.ctx;
const user = () => localUser(app.ctx);
const agent = { type: "agent" as const, id: "codex", name: "Codex" };
const tx = <T>(fn: () => T): T => ctx().db.transaction(fn, "immediate")();
const get = (id: string) => ctx().repos.changes.get(id)!;
const task = (id: string) => ctx().repos.tasks.get(id)!;
const headOf = (mix: string) => branchHead(ctx(), project.id, mix)!;
const length = (mix: string) => timelineDuration(ctx().repos.versions.get(project.id, headOf(mix))!.timeline);
/** Open another mix as the editor's switch does, without applying what waited for it. */
const open = (mix: string) => ctx().db.prepare("UPDATE projects SET branch = ?, head = ? WHERE id = ?").run(mix, headOf(mix), project.id);
const rechecks = () => ctx().repos.tasks.select("project_id = ? AND kind = 'revise'", [project.id], "created_at, rowid");
const finish = (id: string) => tx(() => completeTask(ctx(), task(id), { state: "done" }));
const begin = (id: string) => saveTask(ctx(), { ...task(id), state: "running", startedAt: new Date().toISOString() });
const run = (context: Task["context"] = {}) => createTask(ctx(), { projectId: project.id, kind: "edit", agent: "codex", model: "sample-model",
  instruction: "Edit this", context, createdBy: { type: "human", name: "Editor" }, state: "running", wordsRead: true });

/** A request on main that starts a run of its own on a new mix, "Short", while main stays open. */
function spawn() {
  const parent = run();
  const { branch, task: child } = tx(() => createVersionBranch(ctx(), user(), project.id, { name: "Short", task: { instruction: "Cut it" } }, parent));
  expect(branch.branchId).toBeTruthy();
  return { parent, child: begin(child!.id), mix: { branch: "Short", branchId: branch.branchId } };
}

function save(t: Task, ops: object[]): string {
  const { change } = proposeChange(ctx(), user(), project.id, { fromVersion: headOf(t.context.branch!), taskId: t.id, intent: "requested",
    skipRender: true, description: "Edited", author: agent, ops: ops as TimelineOp[] });
  expect(change.state).toBe("approved");
  return change.appliedVersion!;
}

/** Sound nobody has transcribed, laid over a waiting cut, so that cut has to be rechecked before it goes in. */
const narrate = (t: Task, ...at: number[]) => save(t, [{ op: "addTrack", track: { id: "n1", kind: "audio", name: "Voice",
  clips: at.map((timelineIn, i) => ({ id: `n${i}`, kind: "media", mediaId: "voice", timelineIn, sourceIn: 0, sourceOut: 4 })) } }]);

function stage(t: Task, verdict?: "ask" | "cut"): Change {
  const cuts = [{ start: 10, end: 12 }, { start: 30, end: 35 }];
  const { changes } = submitDialogueCuts(ctx(), user(), project.id, { taskId: t.id, fromVersion: headOf(t.context.branch!), description: "Pass",
    author: agent, cuts: cuts.map(cut => ({ ...cut, review: true, reason: `Retake at ${cut.start}` })) });
  const review = changes.find(c => c.intent === "suggestion")!;
  if (verdict) tx(() => saveCutAssessments(ctx(), get(review.id), task(t.id), { fromVersion: review.fromVersion, toVersion: review.toVersion,
    assessments: cuts.map((cut, index) => ({ index, ...cut, verdict, reason: `Check ${cut.start}?` })) }));
  return get(review.id);
}

const both = [{ index: 0, choice: "cut" as const }, { index: 1, choice: "cut" as const }];
const decide = (pass: Change, choices = both) => performEditAction(ctx(), user(), project.id,
  { action: "decide_calls", changeId: pass.id, branch: "Short", choices, apply: true }, { callerBranch: "main" });

/** The recheck leaves its cut's footage in and finishes. Returns the pass it saved. */
function leaveIn(recheck: Task): Change {
  begin(recheck.id);
  const { change } = reviseStagedCut(ctx(), user(), get(recheck.context.changeId!), recheck.context.cutIndex!, { ...recheck.cutConflict!.range!,
    version: recheck.cutConflict!.version, keep: true, reason: "Narration plays here", taskId: recheck.id, author: agent });
  finish(recheck.id);
  return get(change.id);
}

it("applies the calls a tool decides in another mix there, without checking them against the open mix", async () => {
  const { child } = spawn();
  // The call at 10–12 s spans a join only this mix has. Nothing in the mix changed since.
  save(child, [{ op: "rippleDelete", start: 11, end: 15 }]);
  const pass = stage(child, "ask");
  finish(child.id);
  expect(await decide(pass)).toMatchObject({ branch: "Short", applied: true, outcome: "applied" });
  expect(rechecks()).toEqual([]);
  expect(length("Short")).toBe(49);
  expect(headOf("main")).toBe(first);
});

it("rechecks a moved call decided in another mix on that mix, and puts the pass in there", async () => {
  const { child, mix } = spawn();
  const pass = stage(child, "ask");
  const laid = narrate(child, 9);
  finish(child.id);
  expect(await decide(pass, [both[0]!])).toMatchObject({ branch: "Short", applied: false });
  const [recheck] = rechecks();
  expect(recheck).toMatchObject({ context: { ...mix, changeId: pass.id, cutIndex: 0, version: laid }, cutConflict: { version: laid, approved: true } });
  await decide(get(pass.id), [both[1]!]);
  expect(leaveIn(recheck!)).toMatchObject({ state: "approved", appliedOnto: laid });
  expect(length("Short")).toBe(55);
  expect(headOf("main")).toBe(first);
});

it("keeps every recheck of a mix built in the background on that mix until its settled cuts go in", () => {
  const { child, mix } = spawn();
  const pass = stage(child, "cut");
  const laid = narrate(child, 9, 30);
  finish(child.id);
  const [one] = rechecks();
  expect(one).toMatchObject({ context: { ...mix, changeId: pass.id, cutIndex: 0 }, cutConflict: { version: laid, unasked: true } });
  begin(one!.id);
  const { change } = reviseStagedCut(ctx(), user(), get(pass.id), 0, { start: 10, end: 12, version: laid, reason: "Still a retake", taskId: one!.id, author: agent });
  finish(one!.id);
  const two = rechecks()[1]!;
  expect(two).toMatchObject({ context: { ...mix, changeId: change.id, cutIndex: 1 }, cutConflict: { version: laid } });
  expect(leaveIn(two)).toMatchObject({ state: "approved", appliedOnto: laid });
  expect(length("Short")).toBe(58);
  expect(headOf("main")).toBe(first);
});

it("rechecks on the pass's own mix when the editor has opened another, and waits for them to come back", () => {
  const t = run();
  const pass = stage(t, "ask");
  const laid = narrate(t, 9);
  finish(t.id);
  const mix = { branch: "main", branchId: ctx().repos.projects.header(project.id)!.branchId };
  tx(() => createVersionBranch(ctx(), user(), project.id, { name: "Other", from: first }));
  open("Other");
  const sent = tx(() => saveCutChoices(ctx(), user(), get(pass.id), { fromVersion: pass.fromVersion, toVersion: pass.toVersion, choices: both }));
  const recheck = task(sent.revisionFrom!.taskId);
  expect(recheck).toMatchObject({ context: mix, cutConflict: { version: laid } });
  const left = leaveIn(recheck);
  expect(left).toMatchObject({ state: "ready", applyWhenDone: { userId: user().id } });
  expect(tx(() => approveChange(ctx(), user(), left, { restoredCuts: [0], branch: "main" })).outcome).toBe("rebased");
  expect(length("main")).toBe(55);
  expect(headOf("Other")).toBe(first);
});

it("rechecks a pass the editor adjusted by hand on the mix that pass records", async () => {
  const { child, mix } = spawn();
  const pass = stage(child, "ask");
  const laid = narrate(child, 9);
  finish(child.id);
  open("Short");
  const adjusted = reviseStagedCut(ctx(), user(), get(pass.id), 1, { start: 30, end: 34, version: pass.fromVersion, reason: "Check?" }).change;
  expect(adjusted).toMatchObject(mix);
  expect(adjusted.taskId).toBeUndefined();
  open("main");
  await decide(adjusted, [both[0]!]);
  expect(rechecks()).toMatchObject([{ context: { ...mix, changeId: adjusted.id }, cutConflict: { version: laid } }]);
});

it("refuses to move a staged cut of one mix's pass into another mix", () => {
  const { parent, child } = spawn();
  const pass = stage(child);
  const move = { start: 10, end: 11.5, reason: "A little less" };
  expect(() => reviseStagedCut(ctx(), user(), pass, 0, { ...move, taskId: parent.id, author: agent })).toThrow(/different mix/);
  expect(() => reviseStagedCut(ctx(), user(), pass, 0, move)).toThrow(/different mix/);
  expect(get(pass.id).state).toBe("ready");
  expect(reviseStagedCut(ctx(), user(), pass, 0, { ...move, taskId: child.id, author: agent }).change.taskId).toBe(child.id);
});

it("names the mix an approved edit goes back to be redone on", () => {
  const { child, mix } = spawn();
  const { change } = proposeChange(ctx(), user(), project.id, { fromVersion: first, taskId: child.id, intent: "suggestion", skipRender: true,
    description: "Cut the second take", author: agent, ops: [{ op: "rippleDelete", start: 12, end: 18 }] });
  save(child, [{ op: "rippleDelete", start: 14, end: 22 }]);
  finish(child.id);
  expect(tx(() => approveChange(ctx(), user(), get(change.id), { branch: "Short" }))).toMatchObject({ outcome: "sent_back", task: { context: mix } });
});
