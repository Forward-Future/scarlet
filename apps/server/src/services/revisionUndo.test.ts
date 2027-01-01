import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildThreads, cutInPass, TAKEN_BACK, type Task } from "@scarlet/shared";
import { createProject, timelineFromKeepRanges, type Change, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { localUser } from "../auth.js";
import { approveChange, passToRevise, proposeChange, rejectChange, reopenChange, reviseChange, reviseStagedCut, saveCutAssessments, saveCutChoices,
  submitDialogueCuts } from "./changes.js";
import { recheckApprovedCut, prepareCutReview } from "./changes/cutReview.js";
import { dialogueParts, hasPendingCallRevision } from "./changes/stagedCutLineage.js";
import { recoverTasks, retryTask } from "./taskRecovery.js";
import { cancelTask, completeTask, createTask, saveTask } from "./tasks.js";
import { storeVersion } from "./timeline.js";

let dir: string, app: ScarletApp, project: Project;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-revision-undo-"));
  app = createApp({ dataDir: dir, skillsSeedDir: join(dir, "none"), env: {}, log: () => {} });
  app.ctx.speakers.beside = false;
  project = app.ctx.repos.projects.insert(createProject("Interview"));
  app.ctx.repos.projects.putMedia(project.id, { id: "camera", name: "camera.mov", kind: "video", path: "camera.mov", duration: 120, hasAudio: true }, "ready");
  const first = storeVersion(app.ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  app.ctx.repos.projects.update(project.id, { head: first.version });
});
afterEach(async () => { await app.ctx.close(); rmSync(dir, { recursive: true, force: true }); });

const agent = { type: "agent" as const, id: "codex", name: "Codex", model: "sample-model" };
const ctx = () => app.ctx;
const user = () => localUser(app.ctx);
const tx = <T>(f: () => T): T => ctx().db.transaction(f, "immediate")();
const head = () => ctx().repos.projects.header(project.id)!.head!;
const get = (id: string) => ctx().repos.changes.get(id)!;
const task = (id: string) => ctx().repos.tasks.get(id)!;
const all = () => ctx().repos.changes.select("project_id = ?", [project.id]);
const tasks = () => ctx().repos.tasks.select("project_id = ?", [project.id]);
const waiting = () => ctx().repos.changes.select("project_id = ? AND state = 'ready'", [project.id]).map(c => c.id);
const starts = (id: string) => get(id).cutReasons!.map(c => c.start);
const begin = (id: string) => saveTask(ctx(), { ...task(id), state: "running", startedAt: new Date().toISOString() });
const finish = (id: string) => tx(() => completeTask(ctx(), task(id), { state: "done" }));
const fail = (id: string) => tx(() => completeTask(ctx(), task(id), { state: "failed", error: "The model stopped." }));
const stop = (id: string) => tx(() => cancelTask(ctx(), task(id), { withdrawn: true }));
const reject = (id: string, reason = "Not wanted") => tx(() => rejectChange(ctx(), user(), get(id), reason));
const undo = (id: string) => reject(id, TAKEN_BACK);
const run = (context: Task["context"] = {}) => createTask(ctx(), { projectId: project.id, kind: "edit", agent: "codex", instruction: "Edit this",
  context: { branch: "main", ...context }, createdBy: { type: "human", name: "Editor" }, state: "running", wordsRead: true });

function part(t: Task, cuts: [number, number][]) {
  const { changes } = submitDialogueCuts(ctx(), user(), project.id, { taskId: t.id, fromVersion: head(), description: "Pass", author: agent,
    cuts: cuts.map(([start, end]) => ({ start, end, review: true, reason: `Retake at ${start}` })) });
  const review = get(changes.find(c => c.intent === "suggestion")!.id);
  tx(() => saveCutAssessments(ctx(), get(review.id), task(t.id), { fromVersion: review.fromVersion, toVersion: review.toVersion,
    assessments: (review.cutReasons ?? []).map(({ start, end }, index) => ({ index, start, end, verdict: "ask" as const, reason: `Check ${start}?` }))
      .filter(a => !review.cutAssessments?.some(b => b.index === a.index)) }));
  return get(review.id);
}
function pass() {
  const t = run();
  const made = part(t, [[10, 12], [30, 32], [40, 42]]);
  finish(t.id);
  return made;
}
const choose = (id: string, choices: { index: number; choice: "keep" | "cut" }[]) =>
  tx(() => saveCutChoices(ctx(), user(), get(id), { fromVersion: get(id).fromVersion, toVersion: get(id).toVersion, choices }));
/** A revision sent from a call's card, or about the whole proposal. */
function revise(id: string, cutIndex?: number) {
  const cut = cutIndex === undefined ? undefined : get(id).cutReasons![cutIndex]!;
  const { task: sent } = tx(() => reviseChange(ctx(), user(), get(id), { text: "Start later", assignTo: "codex",
    ...(cut && { position: { time: cut.start, end: cut.end, clipIds: [], version: get(id).fromVersion, cutIndex } }) }));
  return begin(sent.id);
}
const move = (t: Task, id: string, index: number, start: number, end: number) =>
  reviseStagedCut(ctx(), user(), get(id), index, { start, end, reason: "Later", taskId: t.id, author: agent });
const drag = (id: string, index: number, start: number, end: number) =>
  reviseStagedCut(ctx(), user(), get(id), index, { start, end, version: get(id).fromVersion, reason: "Check?" }).change;
const suggest = (t: Task, time: number) => proposeChange(ctx(), user(), project.id, { fromVersion: head(), taskId: t.id, intent: "suggestion",
  skipRender: true, description: "Marker", author: agent, ops: [{ op: "addMarker", marker: { id: "m", time, text: "Here" } }] }).change;
function suggestion() {
  const t = run();
  const made = suggest(t, 5);
  finish(t.id);
  return made;
}

it("gives back the pass, with its calls, when a landed revision of one cut is taken back", () => {
  const p = pass();
  choose(p.id, [{ index: 1, choice: "keep" }]);
  const rev = revise(p.id, 0);
  const next = move(rev, p.id, 0, 10.5, 12).change;
  finish(rev.id);
  expect(get(p.id).state).toBe("revising");
  const told: string[] = [];
  ctx().bus.on("ws", event => { if (event.type === "change.updated") told.push(`${event.change.id}:${event.change.state}`); });
  undo(next.id);
  expect(waiting()).toEqual([p.id]);
  expect(get(p.id).revisionFrom).toBeUndefined();
  expect(get(p.id).cutChoices).toMatchObject([{ index: 1, choice: "keep" }]);
  // The window hears of the pass coming back before it hears the revision go.
  expect(told).toEqual([`${p.id}:ready`, `${next.id}:rejected`]);
});

it.each(["before", "after"])("gives back the pass when a revision that saved twice is stopped %s its save is taken back", when => {
  const p = pass();
  const rev = revise(p.id, 0);
  move(rev, p.id, 0, 10.5, 12);
  const next = move(rev, p.id, 0, 11, 12).change;
  if (when === "before") stop(rev.id);
  undo(next.id);
  if (when === "after") {
    expect(get(p.id).state).toBe("revising");
    stop(rev.id);
  }
  expect(waiting()).toEqual([p.id]);
});

it("gives back a suggestion, and walks back through chained revisions one at a time", () => {
  const first = suggestion();
  const a = revise(first.id);
  const second = suggest(a, 8);
  finish(a.id);
  const b = revise(second.id);
  const third = suggest(b, 9);
  finish(b.id);
  undo(third.id);
  expect(waiting()).toEqual([second.id]);
  expect(get(first.id).state).toBe("revising");
  expect(buildThreads({ changes: all(), tasks: tasks(), notes: [] })[0]).toMatchObject({ needs: "decision", latest: { id: second.id } });
  undo(second.id);
  expect(waiting()).toEqual([first.id]);
});

it("walks back through chained revisions of a pass's cuts", () => {
  const p = pass();
  const a = revise(p.id, 0);
  const one = move(a, p.id, 0, 10.5, 12).change;
  finish(a.id);
  const b = revise(one.id, 1);
  const two = move(b, one.id, 1, 30.5, 32).change;
  finish(b.id);
  undo(two.id);
  expect(waiting()).toEqual([one.id]);
  undo(one.id);
  expect(waiting()).toEqual([p.id]);
});

it("leaves the original replaced when the editor rejects the revision", () => {
  const first = suggestion();
  const rev = revise(first.id);
  const next = suggest(rev, 8);
  finish(rev.id);
  reject(next.id);
  saveTask(ctx(), task(rev.id));
  expect(get(first.id).state).toBe("revising");
  expect(waiting()).toEqual([]);
});

it("keeps the original replaced while another save of the revision stands", () => {
  const first = suggestion();
  const rev = revise(first.id);
  const one = suggest(rev, 8), two = suggest(rev, 20);
  finish(rev.id);
  undo(two.id);
  expect(get(first.id).state).toBe("revising");
  undo(one.id);
  expect(waiting()).toEqual([first.id]);
});

it("gives back a pass whose whole revision moved several cuts", () => {
  const t = run();
  const { changes } = submitDialogueCuts(ctx(), user(), project.id, { taskId: t.id, fromVersion: head(), description: "Pass", author: agent,
    cuts: [{ start: 10, end: 12, review: true, reason: "One" }, { start: 30, end: 32, review: true, reason: "Two" }] });
  const p = changes.find(c => c.intent === "suggestion")!;
  finish(t.id);
  const rev = revise(p.id);
  move(rev, p.id, 0, 10.5, 12);
  const next = move(rev, p.id, 1, 30.5, 32).change;
  expect(starts(next.id)).toEqual([10.5, 30.5]);
  finish(rev.id);
  undo(next.id);
  expect(waiting()).toEqual([p.id]);
  expect(get(p.id).replacedBy).toBeUndefined();
});

it("gives back the pass when a retried revision is taken back", () => {
  const p = pass();
  const rev = revise(p.id, 0);
  fail(rev.id);
  expect(waiting()).toEqual([p.id]);
  const again = begin(retryTask(ctx(), rev.id).id);
  move(again, p.id, 0, 10.5, 12);
  stop(again.id);
  const resumed = begin(retryTask(ctx(), again.id).id);
  const next = move(resumed, p.id, 0, 11, 12).change;
  finish(resumed.id);
  undo(next.id);
  expect(waiting()).toEqual([p.id]);
});

it("leaves a later version another request replaced for the window to reopen", () => {
  const p = pass();
  const rev = revise(p.id, 0);
  const one = move(rev, p.id, 0, 10.5, 12).change;
  const other = run({ threadId: p.taskId, changeId: p.id, cutIndex: 1, time: 30, end: 32 });
  const two = move(other, p.id, 1, 30.5, 32).change;
  const three = move(rev, p.id, 0, 11, 12).change;
  finish(other.id);
  finish(rev.id);
  undo(three.id);
  expect(waiting()).toEqual([]);
  tx(() => reopenChange(ctx(), user(), get(two.id)));
  expect(get(one.id).state).toBe("rejected");
  expect(waiting()).toEqual([two.id]);
});

it("follows a later revision of a pass whose earlier revision was taken back", () => {
  const p = pass();
  const a = revise(p.id, 0);
  const one = move(a, p.id, 0, 10.5, 12).change;
  move(a, p.id, 0, 11, 12);
  finish(a.id);
  undo(get(one.id).replacedBy!);
  const b = revise(p.id, 0);
  const two = move(b, p.id, 0, 10.5, 12).change;
  finish(b.id);
  run({ threadId: p.taskId, changeId: p.id, cutIndex: 1, time: 30, end: 32 });
  expect(cutInPass(two, { changeId: p.id, cutIndex: 1 }, all(), tasks())).toBe(1);
  expect(hasPendingCallRevision(ctx(), get(two.id))).toBe(true);
});

it("builds a revision on an edge dragged while it ran, with the calls made since", () => {
  const p = pass();
  const rev = revise(p.id, 0);
  const dragged = drag(p.id, 1, 30.5, 32);
  expect(get(p.id)).toMatchObject({ state: "revising", replacedBy: dragged.id });
  // The cut being revised still holds the pass, and a prompt built now names the pass that waits.
  expect(hasPendingCallRevision(ctx(), get(dragged.id))).toBe(true);
  expect(() => tx(() => approveChange(ctx(), user(), get(dragged.id), { restoredCuts: [] }))).toThrow(/revising one of this pass/);
  expect(passToRevise(ctx(), get(p.id), rev.id, 0)).toMatchObject({ change: { id: dragged.id }, index: 0 });
  const parts = dialogueParts(project.id, p.taskId!);
  expect(ctx().repos.changes.select(`project_id = ? AND id IN (${parts.ids})`, parts.args).map(c => c.id)).toContain(dragged.id);
  choose(dragged.id, [{ index: 1, choice: "cut" }]);
  // A call sent about the pass as it stood before the drag lands on the dragged one.
  expect(choose(p.id, [{ index: 2, choice: "keep" }]).id).toBe(dragged.id);
  const { change: next, replaced } = move(rev, p.id, 0, 10.5, 12);
  finish(rev.id);
  expect(replaced).toBe(dragged.id);
  expect(starts(next.id)).toEqual([10.5, 30.5, 40]);
  expect(get(next.id).cutChoices).toMatchObject([{ index: 1, choice: "cut" }, { index: 2, choice: "keep" }]);
  expect(waiting()).toEqual([next.id]);
  // Taking the revision back returns to the dragged pass, which the window reopens.
  undo(next.id);
  expect(waiting()).toEqual([]);
  expect(get(dragged.id)).toMatchObject({ state: "rejected", replacedBy: next.id });
  tx(() => reopenChange(ctx(), user(), get(dragged.id)));
  expect(waiting()).toEqual([dragged.id]);
  // Then the drag itself.
  undo(dragged.id);
  expect(waiting()).toEqual([p.id]);
  expect(get(p.id).replacedBy).toBeUndefined();
});

it("builds a revision on another request's move made while it ran", () => {
  const p = pass();
  const rev = revise(p.id, 0);
  const other = run({ threadId: p.taskId, changeId: p.id, cutIndex: 1, time: 30, end: 32 });
  move(other, p.id, 1, 30.5, 32);
  const next = move(rev, p.id, 0, 10.5, 12).change;
  expect(starts(next.id)).toEqual([10.5, 30.5, 40]);
  expect(waiting()).toEqual([next.id]);
});

it.each([["fails", fail], ["is stopped", stop], ["ends without a change", finish]] as const)("keeps only the dragged pass when the revision %s", (_how, end) => {
  const p = pass();
  const rev = revise(p.id, 0);
  const dragged = drag(p.id, 1, 30.5, 32);
  choose(dragged.id, [{ index: 2, choice: "keep" }]);
  end(rev.id);
  expect(waiting()).toEqual([dragged.id]);
  expect(hasPendingCallRevision(ctx(), get(dragged.id))).toBe(false);
  expect(get(dragged.id).cutChoices).toMatchObject([{ index: 2, choice: "keep" }]);
});

it("resumes a stopped revision on the pass dragged while it ran", () => {
  const p = pass();
  const rev = revise(p.id, 0);
  const dragged = drag(p.id, 1, 30.5, 32);
  stop(rev.id);
  const again = begin(retryTask(ctx(), rev.id).id);
  expect(hasPendingCallRevision(ctx(), get(dragged.id))).toBe(true);
  const next = move(again, p.id, 0, 10.5, 12).change;
  expect(starts(next.id)).toEqual([10.5, 30.5, 40]);
  expect(waiting()).toEqual([next.id]);
});

it("keeps a whole pass's earlier move across an interruption", () => {
  const t = run();
  const { changes } = submitDialogueCuts(ctx(), user(), project.id, { taskId: t.id, fromVersion: head(), description: "Pass", author: agent,
    cuts: [{ start: 10, end: 12, review: true, reason: "One" }, { start: 30, end: 32, review: true, reason: "Two" }] });
  const p = changes.find(c => c.intent === "suggestion")!;
  finish(t.id);
  const rev = revise(p.id);
  recoverTasks(ctx());
  const again = begin(task(rev.id).retryTaskId!);
  move(again, p.id, 0, 10.5, 12);
  expect(starts(move(again, p.id, 1, 30.5, 32).change.id)).toEqual([10.5, 30.5]);
});

it("returns to the pass being revised when a drag made meanwhile is taken back", () => {
  const p = pass();
  const rev = revise(p.id, 0);
  const dragged = drag(p.id, 1, 30.5, 32);
  undo(dragged.id);
  expect(get(p.id).state).toBe("revising");
  expect(get(p.id).replacedBy).toBeUndefined();
  const next = move(rev, p.id, 0, 10.5, 12).change;
  finish(rev.id);
  expect(starts(next.id)).toEqual([10.5, 30, 40]);
  expect(waiting()).toEqual([next.id]);

  const later = revise(next.id, 0);
  const again = drag(next.id, 2, 40.5, 42);
  stop(later.id);
  expect(waiting()).toEqual([again.id]);
  undo(again.id);
  expect(waiting()).toEqual([next.id]);
});

it("leaves the pass replaced when the dragged one is rejected or applied", () => {
  const p = pass();
  const rev = revise(p.id, 0);
  const dragged = drag(p.id, 1, 30.5, 32);
  reject(dragged.id);
  stop(rev.id);
  expect(waiting()).toEqual([]);

  const q = pass();
  const other = revise(q.id, 0);
  const moved = drag(q.id, 1, 30.5, 32);
  stop(other.id);
  tx(() => approveChange(ctx(), user(), get(moved.id), { restoredCuts: [] }));
  expect(get(moved.id).state).toBe("approved");
  expect(waiting()).toEqual([]);
});

function recheck(p: Change, index: number) {
  const review = prepareCutReview(ctx(), get(p.id)).review!;
  const { task: sent } = tx(() => recheckApprovedCut(ctx(), ctx().repos.projects.header(project.id)!, get(p.id), review,
    { index, range: review.cuts[index]!.removed, reason: "Moved." }, head(), get(p.id).cutChoices ?? []));
  return begin(sent.id);
}

it("lands a recheck on the pass dragged while it ran, and gives the pass back when its result is taken back", () => {
  const p = pass();
  const check = recheck(p, 0);
  const dragged = drag(p.id, 1, 30.5, 32);
  const next = reviseStagedCut(ctx(), user(), get(p.id), 0, { start: 10, end: 12, version: head(), reason: "Again", taskId: check.id, author: agent }).change;
  finish(check.id);
  expect(starts(next.id)).toEqual([10, 30.5, 40]);
  expect(waiting()).toEqual([next.id]);
  expect(get(dragged.id).replacedBy).toBe(next.id);

  const again = recheck(get(next.id), 2);
  const last = reviseStagedCut(ctx(), user(), get(next.id), 2, { start: 40, end: 42, version: head(), reason: "Again", taskId: again.id, author: agent }).change;
  finish(again.id);
  undo(last.id);
  expect(waiting()).toEqual([next.id]);
});
