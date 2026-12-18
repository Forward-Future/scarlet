import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { threadTimeline, type Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { proposeChange, submitDialogueCuts } from "./changes.js";
import { recordHistoryEdit } from "./cutHistory.js";
import { instructionCheckContext } from "./instructionCheck.js";
import { taskPrompt } from "./taskPrompts.js";
import { appendTaskEvent, completeTask, createTask } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";
import { fitCheck } from "./watchReviewCheck.js";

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
const todo = "Which files have the examples for the introduction?";
const demoChoice = "Which of the two demos should play first?";
const verified = { id: 1, status: "verified", kind: "picture", start: 6, end: 10, evidence: "Both examples play.", todo };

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

it("recovers a spoken direction before an interruption and leaves a real To do at the new join", async () => {
  const task = prepare(true);
  done(task, "Showed both demos");
  const [check] = checks();
  expect(check).toMatchObject({ state: "queued", context: { checksTaskId: task.id } });
  expect(instructionCheckContext(app.ctx, check!).cues).toMatchObject([{ at: 8, removed: "Put the demos here", before: "Here are two examples", after: "Now another topic" }]);
  expect(taskPrompt(app.ctx, check!).systemPrompt).toContain("Brief glimpses");
  const before = head();
  // Finish through the same request as the desktop, which also saves the task's final state.
  const response = await app.app.request(`/api/tasks/${check!.id}/complete`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ state: "done", summary: JSON.stringify([{ id: 1, status: "input", todo }]) }),
  });
  expect(response.status).toBe(200);
  expect(app.ctx.repos.tasks.get(check!.id)?.state).toBe("done");
  expect(head().markers).toMatchObject([{ kind: "todo", text: todo, time: 8, resolved: false }]);
  expect(head().tracks).toEqual(before.tracks);
  const saved = app.ctx.repos.tasks.get(task.id)!;
  expect(app.ctx.repos.changes.get(saved.changeIds.at(-1)!)).toMatchObject({ state: "approved", taskId: task.id,
    timelineEdits: [{ range: { start: 8, end: 8 } }] });
  expect(checks()).toHaveLength(1);
});

it.each([["wrong version", "old", [7, 9]], ["elsewhere", "head", [2, 5]], ["no pictures", "head", []], ["single frame", "head", [7, 7]],
  ["in place", "head", [7, 9]]] as const)("checks playback evidence for a claimed visual fulfillment (%s)", (which, version, times) => {
  done(prepare(), "Done");
  const check = checks()[0]!;
  if (times.length) appendTaskEvent(app.ctx, check, { taskId: check.id, type: "log", text: "",
    data: { kind: "instruction_evidence", version: version === "head" ? head().version : version, times } });
  done(check, JSON.stringify([verified]));
  expect(head().markers).toHaveLength(0);
  const repairs = app.ctx.repos.tasks.select("kind = 'edit'").filter(t => t.context.reviewRepair);
  expect(repairs).toHaveLength(which === "in place" ? 0 : 1);
  if (repairs.length) expect(repairs[0]!.context.reviewRepair!.findings).toMatchObject([{ unverified: true }]);
});

it("keeps the original review, its evidence and both findings when the instruction check adds a To do", () => {
  const task = prepare();
  done(task, "Done");
  const review = reviews()[0]!;
  const version = head().version;
  appendTaskEvent(app.ctx, review, { type: "log", text: "", data: {
    kind: "edit_heard", confirmed: true, version, from: 0, to: 26,
  } });
  done(checks()[0]!, JSON.stringify([{ id: 1, status: "input", todo }]));
  const [marker] = head().markers;
  expect(marker).toMatchObject({ kind: "todo", time: 10, text: todo });
  expect(head().version).not.toBe(version);
  // Only the original playback counts, even if the later version is otherwise equivalent.
  appendTaskEvent(app.ctx, app.ctx.repos.tasks.get(review.id)!, { type: "log", text: "", data: {
    kind: "edit_watched", confirmed: true, watched: true, version: head().version, from: 0, to: 26,
  } });
  const issue = "Which of the two closing takes should play here?";
  done(review, JSON.stringify([{ start: 10, check: todo }, { start: 24, end: 25, check: issue, needsInput: true }]));
  expect(reviews()).toHaveLength(1);
  expect(app.ctx.repos.tasks.get(task.id)?.reviewPlayback).toMatchObject({ version, status: "partial", unheard: [] });
  expect(head().markers).toContainEqual(marker);
  const flags = app.ctx.repos.changes.select("project_id = ?", [projectId]).flatMap(c => (c.flags ?? []).map(f => f.check));
  expect([...flags, ...head().markers.map(m => m.text)].sort()).toEqual([issue, todo].sort());
  expect(app.ctx.repos.tasks.select("kind = 'edit'").filter(t => t.context.reviewRepair)).toHaveLength(0);
});

it("repairs what it could read of a first review when the instruction check adds a To do before the second", () => {
  done(prepare(), "Done");
  done(checks()[0]!, JSON.stringify([{ id: 1, status: "input", todo }]));
  const line = { start: 24, end: 25, check: "The closing line plays twice." };
  done(reviews()[0]!, JSON.stringify([{ start: 10, check: todo }, line, { start: "at 20 s", check: "The chart flashes." }]));
  done(reviews()[1]!, "[]");
  const repairs = app.ctx.repos.tasks.select("kind = 'edit'").filter(t => t.context.reviewRepair);
  expect(repairs.map(t => t.context.reviewRepair)).toMatchObject([{ version: head().version, findings: [line] }]);
  expect(head().markers).toMatchObject([{ text: todo }]);
});

it.each([45, 45.1])("keeps one To do when the final review leaves it before the instruction check finishes at %s", at => {
  done(prepare(false, 60), "Done");
  done(reviews()[0]!, JSON.stringify([{ start: 45, end: 46, check: demoChoice, needsInput: true }]));
  const marked = head();
  expect(marked.markers).toMatchObject([{ kind: "todo", time: 45, text: demoChoice }]);
  done(checks()[0]!, JSON.stringify([{ id: 1, status: "input", at, todo: demoChoice }]));
  expect(checks()).toHaveLength(1);
  expect(head()).toEqual(marked);
});

function listedTodos() {
  const { projects, versions } = app.ctx.repos;
  const project = projects.header(projectId)!;
  const rows = projects.threads(projectId).flatMap(thread => threadTimeline(thread, head(), versions.links(projectId),
    version => versions.get(projectId, version)?.timeline, project.settings.fps));
  return rows.flatMap(row => row.todo ? [row.todo] : []).sort();
}

it("keeps an unrelated finding separate from a new To do at the same moment", () => {
  done(prepare(false, 60), "Done");
  done(checks()[0]!, JSON.stringify([{ id: 1, status: "input", at: 45, todo }]));
  const issue = "Which sponsor should go here?";
  done(reviews()[0]!, JSON.stringify([{ start: 45, end: 46, check: issue, needsInput: true }]));
  expect(head().markers.map(m => m.text).sort()).toEqual([todo, issue].sort());
  expect(app.ctx.repos.changes.select("project_id = ?", [projectId]).flatMap(c => c.flags ?? [])).toEqual([]);
  expect(listedTodos()).toEqual([todo, issue].sort());
});

it("gives separate review rows to findings saved together at the same instant", () => {
  done(prepare(false, 60), "Done");
  const issues = [demoChoice, "Which track should play under the demos?"];
  done(reviews()[0]!, JSON.stringify(issues.map(check => ({ start: 45, end: 46, check, needsInput: true }))));
  expect(listedTodos()).toEqual(issues.sort());
});

const longOpening = "Which take should play over the comparison of the original recording with the final edit while the presenter explains the difference in ";

it("keeps both full instructions when two findings would shorten to the same words", () => {
  done(prepare(false, 60), "Done");
  const issues = [longOpening + "pacing?", longOpening + "color?"];
  done(reviews()[0]!, JSON.stringify(issues.map(check => ({ start: 45, end: 46, check, needsInput: true }))));
  done(checks()[0]!, JSON.stringify([{ id: 1, status: "input", at: 45.1, todo: issues[1] }]));
  expect(listedTodos()).toEqual(issues.sort());
});

it.each([true, false])("compares the full To do across checks in either order (review first %s)", reviewFirst => {
  done(prepare(false, 60), "Done");
  const text = longOpening + "pacing?";
  const review = () => done(reviews()[0]!, JSON.stringify([{ start: 45, end: 46, check: text, needsInput: true }]));
  const instructions = () => done(checks()[0]!, JSON.stringify([{ id: 1, status: "input", at: 45.1, todo: text.replace("the presenter", "the\npresenter") }]));
  if (reviewFirst) { review(); instructions(); } else { instructions(); review(); }
  expect(head().markers.map(m => m.text.replace(/\s+/g, " "))).toEqual([reviewFirst ? fitCheck(text) : text]);
  expect(app.ctx.repos.changes.select("project_id = ?", [projectId]).flatMap(c => c.flags ?? [])).toEqual([]);
});

it("keeps distinct To dos with the same opening words", () => {
  done(prepare(false, 60), "Done");
  done(reviews()[0]!, JSON.stringify([{ start: 45, end: 46, check: longOpening + "pacing?", needsInput: true }]));
  done(checks()[0]!, JSON.stringify([{ id: 1, status: "input", at: 45.1, todo: longOpening + "color?" }]));
  expect(head().markers.map(m => m.text)).toEqual([fitCheck(longOpening + "pacing?"), longOpening + "color?"]);
});

it("uses instruction evidence from the checked version after a final review adds a To do", () => {
  done(prepare(false, 60), "Done");
  const check = checks()[0]!;
  const version = head().version;
  appendTaskEvent(app.ctx, check, { type: "log", text: "",
    data: { kind: "instruction_evidence", version, times: [7, 9] } });
  done(reviews()[0]!, JSON.stringify([{ start: 45, end: 46, check: "Which ending should I use?", needsInput: true }]));
  const marked = head();
  expect(marked.version).not.toBe(version);
  done(check, JSON.stringify([verified]));
  expect(checks()).toHaveLength(1);
  expect(head()).toEqual(marked);
});

it("still retries an unreadable review after the other check has added a To do", () => {
  const task = prepare();
  done(task, "Done");
  done(checks()[0]!, JSON.stringify([{ id: 1, status: "input", todo }]));
  done(reviews()[0]!, "invalid");
  expect(reviews()).toHaveLength(2);
  expect(reviews()[1]?.context.version).toBe(head().version);
  done(reviews()[1]!, "[]");
  expect(app.ctx.repos.tasks.get(task.id)?.reviewPlayback?.status).toBe("unverified");
  expect(head().markers).toMatchObject([{ text: todo }]);
});

it("rechecks when playback moved and respects a To do already left by another edit", () => {
  done(prepare(), "Done");
  const check = checks()[0]!;
  proposeChange(app.ctx, localUser(app.ctx), projectId, { taskId: edit().id, intent: "requested", description: "Mark demos", skipRender: true,
    ops: [{ op: "addMarker", marker: { id: "already", time: 10, text: "Add examples", kind: "todo", resolved: false } }] });
  done(check, JSON.stringify([{ id: 1, status: "input", todo }]));
  expect(checks()).toHaveLength(2);
  done(reviews()[0]!, JSON.stringify([{ start: 10, check: "Stale finding" }]));
  expect(reviews()).toHaveLength(2);
  expect(reviews()[1]?.context.version).toBe(head().version);
  expect(app.ctx.repos.tasks.select("kind = 'edit'").filter(t => t.context.reviewRepair)).toHaveLength(0);
  expect(app.ctx.repos.changes.select("project_id = ?", [projectId]).flatMap(c => c.flags ?? [])).toEqual([]);
  const next = checks()[1]!;
  expect(instructionCheckContext(app.ctx, next).todos[0]?.id).toBe("already");
  done(next, JSON.stringify([{ id: 1, status: "existing", markerId: "already" }]));
  expect(head().markers).toHaveLength(1);
});

/** Another request cuts a pause while a check is reading the video. */
const cutMeanwhile = (start: number, length = 0.5) => proposeChange(app.ctx, localUser(app.ctx), projectId, { taskId: edit().id, intent: "requested",
  description: "Trimmed a pause", skipRender: true, ops: [{ op: "rippleDelete", start, end: start + length }] });
const repairs = () => app.ctx.repos.tasks.select("kind = 'edit'").filter(t => t.context.reviewRepair);

/** The video changes elsewhere under the first check, then at `second` under the only one that follows. */
function checkedTwice(second: number, answer: object, small = false) {
  done(prepare(false, 60, small), "Done");
  const summary = JSON.stringify([{ id: 1, ...answer }]);
  cutMeanwhile(30);
  done(checks()[0]!, summary);
  expect(checks()).toHaveLength(2);
  expect(head().markers).toHaveLength(0);
  cutMeanwhile(second);
  done(checks()[1]!, summary);
  expect(checks()).toHaveLength(2);
}

it.each([["after", 40, 10], ["before", 2, 9.5]] as const)("leaves the To do when the video changed %s the direction during both checks", (_, at, time) => {
  checkedTwice(at, { status: "input", todo });
  expect(head().markers).toMatchObject([{ kind: "todo", text: todo, time }]);
});

it("repairs an unfinished direction when the video changed before it during both checks", () => {
  checkedTwice(2, { status: "repair", todo: "Show the demo." });
  expect(head().markers).toHaveLength(0);
  // On the version and clock the check read: the repair finds them on the video as it is now.
  expect(repairs().map(t => t.context.reviewRepair)).toMatchObject([
    { version: checks()[1]!.context.version, findings: [{ start: 10, check: "Show the demo.", unverified: true }] },
  ]);
});

it("tells the editor where a small request left a direction undone when the video changed before it during both checks", () => {
  checkedTwice(2, { status: "repair", todo: "Show the demo." }, true);
  expect(repairs()).toHaveLength(0);
  expect(head().markers).toMatchObject([{ kind: "todo", text: "Show the demo.", time: 9.5 }]);
});

it("leaves out a direction whose own place changed during the second check, and says so in the log", () => {
  const logged = vi.spyOn(app.ctx, "log");
  checkedTwice(9.8, { status: "input", todo });
  expect(head().markers).toHaveLength(0);
  expect(repairs()).toHaveLength(0);
  expect(logged.mock.calls.filter(([line]) => /\[instructions\].*1 unfinished direction left out/.test(line))).toHaveLength(1);
});

it("leaves out a direction whose demo went in right at the join during the second check", () => {
  done(prepare(false, 60), "Done");
  const summary = JSON.stringify([{ id: 1, status: "input", todo }]), join = 271 / 30;
  cutMeanwhile(2, 29 / 30);
  done(checks()[0]!, summary);
  // To the millisecond, the direction reads as just before the join.
  expect(instructionCheckContext(app.ctx, checks()[1]!).cues).toMatchObject([{ at: 9.033 }]);
  proposeChange(app.ctx, localUser(app.ctx), projectId, { taskId: edit().id, intent: "requested", description: "Added the demo", skipRender: true,
    ops: [{ op: "rippleInsertGap", at: join, duration: 4 },
      { op: "addClip", trackId: "v1", clip: { id: "demo", kind: "media", mediaId: "cam", timelineIn: join, sourceIn: 40, sourceOut: 44 } }] });
  done(checks()[1]!, summary);
  expect(head().markers).toHaveLength(0);
});

it("keeps one To do when the final review left it before the video changed under the second check", () => {
  done(prepare(false, 60), "Done");
  cutMeanwhile(30);
  done(checks()[0]!, "[]");
  done(reviews()[0]!, JSON.stringify([{ start: 45.1, end: 46, check: demoChoice, needsInput: true }]));
  expect(head().markers).toMatchObject([{ text: demoChoice, time: 44.6 }]);
  cutMeanwhile(20);
  done(checks()[1]!, JSON.stringify([{ id: 1, status: "input", at: 44.7, todo: demoChoice }]));
  expect(head().markers).toMatchObject([{ kind: "todo", text: demoChoice, time: 44.1 }]);
});

it.each([["the same long question", longOpening + "pacing?", 45.1, [44]], ["another question", "Which sponsor should go here?", 45, [44, 44]]] as const)(
  "compares a direction with %s the final review left there when the video changed before it during the second check", (_, asked, at, times) => {
    done(prepare(false, 60), "Done");
    cutMeanwhile(30);
    done(checks()[0]!, "[]");
    done(reviews()[0]!, "invalid");
    done(reviews()[1]!, JSON.stringify([{ start: 45, end: 46, check: asked, needsInput: true }]));
    expect(head().markers).toMatchObject([{ text: fitCheck(asked), time: 45 }]);
    cutMeanwhile(20, 1);
    done(checks()[1]!, JSON.stringify([{ id: 1, status: "input", at, todo: longOpening + "pacing?" }]));
    expect(head().markers.map(m => m.time)).toEqual(times);
  });

const undo = (version: string) => recordHistoryEdit(app.ctx, localUser(app.ctx), projectId, version, "revert", head().version, "main");

it("leaves the To do when what changed during the first check is undone during the second", () => {
  done(prepare(false, 60), "Done");
  const summary = JSON.stringify([{ id: 1, status: "input", todo }]);
  cutMeanwhile(5);
  done(checks()[0]!, summary);
  undo(head().version);
  done(checks()[1]!, summary);
  expect(head().markers).toMatchObject([{ kind: "todo", text: todo, time: 10 }]);
});

it.each([["in the middle", 60, 10], ["at the very start", 60, 0], ["at the very end", 14, 10]] as const)(
  "says nothing of a direction the editor put back %s of the video during the second check", (_, duration, at) => {
    done(prepare(false, duration, false, at), "Done");
    const { version } = head(), summary = JSON.stringify([{ id: 1, status: "input", todo }]);
    cutMeanwhile(5);
    done(checks()[0]!, summary);
    undo(version);
    done(checks()[1]!, summary);
    expect(checks()).toHaveLength(2);
    expect(head().markers).toHaveLength(0);
  });

it.each([[1, "music"], [1, "captions"], [1, "a grade"], [0, "a picture"]] as const)("leaves %i To dos when %s goes over the direction during the second check", (left, what) => {
  const { projects } = app.ctx.repos;
  projects.putMedia(projectId, { id: "song", name: "song.mp3", path: "song.mp3", kind: "audio", duration: 120, hasAudio: true }, "ready");
  projects.putMedia(projectId, { id: "card", name: "card.mov", path: "card.mov", kind: "graphic", duration: 10, hasAudio: false }, "ready");
  done(prepare(false, 60), "Done");
  const summary = JSON.stringify([{ id: 1, status: "input", todo }]);
  cutMeanwhile(30);
  done(checks()[0]!, summary);
  const media = (id: string, timelineIn: number, sourceOut: number) => ({ id, kind: "media", mediaId: id, timelineIn, sourceIn: 0, sourceOut });
  const track = { muted: false, hidden: false };
  const ops = {
    "music": [{ op: "addTrack", track: { ...track, id: "a9", kind: "audio", name: "Music", clips: [{ ...media("song", 1, 50), volume: 0.2 }] } }],
    "captions": [{ op: "addTrack", track: { ...track, id: "c9", kind: "caption", name: "Captions", clips: [{ id: "line", kind: "caption", timelineIn: 8, timelineOut: 12, text: "Some words", enabled: true }] } }],
    "a grade": head().tracks.flatMap(t => t.clips).map(c => ({ op: "updateClip", clipId: c.id, patch: { effects: [{ type: "grade", params: { exposure: 0.3 }, enabled: true }] } })),
    "a picture": [{ op: "addTrack", track: { ...track, id: "v9", kind: "video", name: "Graphics", clips: [media("card", 8, 4)] } }],
  }[what];
  proposeChange(app.ctx, localUser(app.ctx), projectId, { taskId: edit().id, intent: "requested", description: "Added " + what, skipRender: true, ops } as never);
  done(checks()[1]!, summary);
  expect(head().markers.map(m => [m.text, m.time])).toEqual(left ? [[todo, 10]] : []);
});

/** The direction was the last thing said. Cut off, it leaves 281 frames: 9.3666… s, which reads as 9.367. */
function prepareToTheEnd() {
  const task = prepare(false, 14);
  proposeChange(app.ctx, localUser(app.ctx), projectId, { taskId: task.id, intent: "requested", description: "Trimmed a pause", skipRender: true,
    ops: [{ op: "rippleDelete", start: 2, end: 2 + 19 / 30 }] });
  done(task, "Done");
  const check = checks()[0]!;
  expect(instructionCheckContext(app.ctx, check)).toMatchObject({ duration: 281 / 30, cues: [{ at: 9.367 }] });
  return check;
}

it("leaves the To do for a direction at the very end of the video", () => {
  done(prepareToTheEnd(), JSON.stringify([{ id: 1, status: "input", todo }]));
  expect(head().markers).toMatchObject([{ kind: "todo", text: todo, time: expect.closeTo(281 / 30, 9) }]);
  expect(checks()).toHaveLength(1);
});

it("leaves the To do at the very end of the video when it changed before that during both checks", () => {
  done(prepare(false, 14), "Done");
  const summary = JSON.stringify([{ id: 1, status: "input", todo }]);
  // 280 frames are left: 9.3333… s, which reads as 9.333.
  cutMeanwhile(2, 20 / 30);
  done(checks()[0]!, summary);
  cutMeanwhile(4);
  done(checks()[1]!, summary);
  expect(head().markers).toMatchObject([{ kind: "todo", text: todo, time: 8.833 }]);
});

it("takes what plays up to the very end of the video as evidence", () => {
  const check = prepareToTheEnd();
  appendTaskEvent(app.ctx, check, { type: "log", text: "", data: { kind: "instruction_evidence",
    clock: "edit", version: head().version, from: 6, to: 281 / 30, watched: true } });
  done(check, JSON.stringify([{ ...verified, start: 6, end: 9.367 }]));
  expect(repairs()).toHaveLength(0);
  expect(head().markers).toHaveLength(0);
  // Nothing is left to check again.
  expect(checks()).toHaveLength(1);
});

it("leaves ordinary edits and non-instruction asides alone", () => {
  done(edit(), "No change");
  expect(checks()).toHaveLength(0);
  done(prepare(), "Done");
  done(checks()[0]!, '[{"id":1,"status":"aside"}]');
  expect(head().markers).toHaveLength(0);
});


it("retries a missing decision once and keeps the original words when an unsupported claim omits its action", () => {
  done(prepare(), "Done");
  done(checks()[0]!, "[]");
  expect(checks()).toHaveLength(2);
  done(checks()[1]!, JSON.stringify([{ ...verified, todo: undefined }]));
  expect(head().markers).toHaveLength(0);
  const repair = app.ctx.repos.tasks.select("kind = 'edit'").find(t => t.context.reviewRepair);
  expect(repair?.context.reviewRepair?.findings).toMatchObject([{ start: 10, check: expect.stringContaining("Put the demos here"), unverified: true }]);
  expect(checks()).toHaveLength(2);
});

it.each(["dialogue", "sound"])("requires the matching %s evidence on the edited passage", kind => {
  done(prepare(), "Done");
  const check = checks()[0]!;
  appendTaskEvent(app.ctx, check, { taskId: check.id, type: "log", text: "", data: { kind: "instruction_evidence",
    version: head().version, ...(kind === "sound" ? { from: 6, to: 10 } : { transcript: { start: 6, end: 10 } }) } });
  done(check, JSON.stringify([{ ...verified, kind }]));
  expect(head().markers).toHaveLength(0);
});

it.each(["picture", "sound"] as const)("takes a watched stretch of the edit as picture evidence, never as sound (%s)", kind => {
  done(prepare(), "Done");
  const check = checks()[0]!;
  appendTaskEvent(app.ctx, check, { taskId: check.id, type: "log", text: "", data: { kind: "instruction_evidence",
    clock: "edit", version: head().version, from: 6, to: 10, watched: true } });
  done(check, JSON.stringify([{ ...verified, kind }]));
  expect(head().markers).toHaveLength(0);
  const repairs = app.ctx.repos.tasks.select("kind = 'edit'").filter(t => t.context.reviewRepair);
  expect(repairs).toHaveLength(kind === "picture" ? 0 : 1);
});

it("checks at the request's effort, with the files a watch or a listen opens", () => {
  const first = prepare();
  app.ctx.repos.tasks.put({ ...app.ctx.repos.tasks.get(first.id)!, effort: "high" });
  done(first, "Done");
  const [check] = checks();
  expect(check).toMatchObject({ agent: "codex", effort: "high" });
  expect(taskPrompt(app.ctx, check!)).toMatchObject({ workspace: true });
});

it.each([true, false])("combines unfinished directions and playback findings while queued (watch first %s)", watchFirst => {
  const task = prepare();
  done(task, "Done");
  const watch = () => done(reviews()[0]!, JSON.stringify([{ start: 16, end: 18, check: "A line plays twice." }]));
  const directions = () => done(checks()[0]!, JSON.stringify([{ id: 1, status: "repair", todo: "Show the demo." }]));
  if (watchFirst) { watch(); directions(); } else { directions(); watch(); }
  const repairs = app.ctx.repos.tasks.select("kind = 'edit'").filter(t => t.context.reviewRepair);
  expect(repairs).toHaveLength(1);
  expect(repairs[0]!.context.reviewRepair!.findings.map(f => f.check).sort()).toEqual(["A line plays twice.", "Show the demo."]);
  expect(head().markers).toHaveLength(0);
  const saved = submitDialogueCuts(app.ctx, localUser(app.ctx), projectId, {
    taskId: repairs[0]!.id, fromVersion: head().version, description: "Removed the repeated word",
    cuts: [{ start: 16, end: 16.5, review: false, kind: "retake", reason: "The sentence restarts." }],
  });
  expect(saved.changes).toMatchObject([{ state: "approved", threadId: task.id }]);
});

it("tells the editor what a small request left undone, and repairs none of it", () => {
  const task = prepare(false, 60, true);
  done(task, "Cut the aside");
  const { tracks } = head();
  done(checks()[0]!, JSON.stringify([verified]));
  expect(app.ctx.repos.tasks.select("kind = 'edit'").filter(t => t.context.reviewRepair)).toHaveLength(0);
  expect(head().tracks).toEqual(tracks);
  expect(head().markers).toMatchObject([{ kind: "todo", time: 10, text: todo }]);
  expect(checks()).toHaveLength(1);
});
