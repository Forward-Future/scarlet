import { describe, expect, it } from "vitest";
import { Change, Note } from "@scarlet/timeline";
import { Task } from "./tasks.js";
import { archivedMixName, buildThreads, countReviewDecisions, isArchivedMixName, noteThread, requestText, reuseThreads, threadRevision, unarchivedMixName } from "./threads.js";
import { aboutChange, openDialogueReview, sameRun } from "./taskQueue.js";
import { callNumbers } from "./passCalls.js";
import { taskRunKind } from "./skillCommands.js";

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const task = (id: string, fields: Record<string, unknown> = {}): Task => Task.parse({ id, projectId: "p", kind: "edit", agent: "claude", instruction: `Do ${id}`,
  state: "done", createdBy: { type: "human", name: "Editor" }, createdAt: at(0), ...fields });
const change = (id: string, fields: Record<string, unknown> = {}): Change => Change.parse({ id, projectId: "p", fromVersion: "v0", toVersion: "v1", description: `Change ${id}`,
  author: { type: "agent", name: "Scarlet" }, state: "ready", createdAt: at(1), ...fields });
const pass = (fields: Record<string, unknown> = {}) => change("pass", { intent: "suggestion", threadId: "request", taskId: "run",
  cutReasons: [{ start: 1, end: 2, reason: "Retake" }], ...fields });

describe("noteThread", () => {
  it("is the note's own words and its replies", () => {
    const reply = { text: "Trimmed it.", author: { type: "agent" as const, name: "Scarlet" }, createdAt: at(2) };
    expect(noteThread({ text: "Too long here", replies: [reply] })).toEqual({ text: "Too long here", replies: [reply] });
    expect(noteThread({ text: "Too long here" })).toEqual({ text: "Too long here", replies: [] });
  });

  it("reads replies an older note had appended to its text back out, before any saved since", () => {
    const later = { text: "Shorter still.", author: { type: "agent" as const, name: "Scarlet" } };
    const note = { text: "Too long here\n\n— Matt: Trimmed two seconds: 0:10 to 0:12.\n\n— Scarlet (claude): Done.\nAnd checked.", replies: [later] };
    expect(noteThread(note)).toEqual({ text: "Too long here", replies: [{ text: "Trimmed two seconds: 0:10 to 0:12." }, { text: "Done.\nAnd checked." }, later] });
  });

  it("leaves a dash the author wrote in the note where it is", () => {
    for (const text of ["Cut this\n\n— not the next line", "Two parts\n\n— first\n\n— second", "A — B: C", `x\n\n— ${"n".repeat(81)}: too long to be a name`]) {
      expect(noteThread({ text }), text).toEqual({ text, replies: [] });
    }
  });
});

describe("a dialogue pass that holds the queue", () => {
  it("is open while its staged cuts wait on the editor", () => {
    expect(openDialogueReview(pass(), [])).toBe(true);
    for (const state of ["proposed", "rendering", "approved", "rejected", "failed"]) expect(openDialogueReview(pass({ state }), []), state).toBe(false);
    // Only a pass that staged cuts: not a requested edit, and not a suggestion without them.
    expect(openDialogueReview(pass({ intent: "requested" }), [])).toBe(false);
    expect(openDialogueReview(pass({ cutReasons: [] }), [])).toBe(false);
    expect(openDialogueReview(pass({ cutReasons: undefined }), [])).toBe(false);
  });

  it("stays open while a revision of it is queued or running, and not once that revision has ended", () => {
    const revising = pass({ state: "revising" });
    const revision = (state: string, changeId = "pass") => task("revision", { kind: "revise", state, context: { changeId } });
    for (const state of ["queued", "claimed", "running", "waiting_for_user"]) expect(openDialogueReview(revising, [revision(state)]), state).toBe(true);
    for (const state of ["done", "failed", "cancelled"]) expect(openDialogueReview(revising, [revision(state)]), state).toBe(false);
    expect(openDialogueReview(revising, [revision("running", "another")])).toBe(false);
    expect(openDialogueReview(revising, [])).toBe(false);
  });

  it("doesn't hold a reply in its thread or a revision of it", () => {
    expect(aboutChange(task("reply", { context: { threadId: "request" } }), pass())).toBe(true);
    expect(aboutChange(task("revision", { context: { changeId: "pass", threadId: "elsewhere" } }), pass())).toBe(true);
    // A task with no thread of its own starts one under its id.
    expect(aboutChange(task("request"), pass())).toBe(true);
    expect(aboutChange(task("zoom"), pass())).toBe(false);
    expect(aboutChange(task("zoom", { context: { threadId: "other", changeId: "other" } }), pass())).toBe(false);
  });
});

describe("runs and requests", () => {
  it("treats a run and the task that resumed it as one run", () => {
    const first = task("run"), resumed = task("again", { resumeRootId: "run" }), third = task("third", { resumeRootId: "run" });
    expect(sameRun(first, resumed)).toBe(true);
    expect(sameRun(resumed, third)).toBe(true);
    expect(sameRun(first, first)).toBe(true);
    expect(sameRun(first, task("other"))).toBe(false);
    expect(sameRun(first, undefined)).toBe(false);
  });

  it("knows what a request is when it is sent: a dialogue pass, a request about one staged cut, or neither", () => {
    expect(taskRunKind(task("t", { instruction: "/dialogue-pass" }))).toBe("pass");
    expect(taskRunKind(task("t", { instruction: "History…\nRequest: /dialogue-pass keep it tight", context: { message: "/dialogue-pass keep it tight" } }))).toBe("pass");
    expect(taskRunKind(task("t", { instruction: "/dialogue-pass", context: { dialogueOperation: "none", skillIds: ["custom"] } }))).toBeUndefined();
    expect(taskRunKind(task("t", { instruction: "Run the pass", context: { skillIds: ["skl_dialogue"] } }))).toBeUndefined();
    // A request about one staged cut is that, even when it carries the pass's skill.
    expect(taskRunKind(task("t", { instruction: "Start it later.", context: { changeId: "c1", cutIndex: 0, skillIds: ["skl_dialogue"] } }))).toBe("cut");
    // The command anywhere in the request runs the skill, as the message box sends it, and so does its alias for pauses:
    // either is a pass before the skill's id is known, and when it can't be.
    expect(taskRunKind(task("t", { instruction: "Keep it tight /dialogue-pass" }))).toBe("pass");
    expect(taskRunKind(task("t", { instruction: "Redo what /dialogue-pass did to the intro" }))).toBe("pass");
    expect(taskRunKind(task("t", { instruction: "/tighten-pauses-here around the demo" }))).toBe("pass");
    // Anything else has no kind: a plain request, a command that is part of a longer word or path, one about an applied edit.
    expect(taskRunKind(task("t", { instruction: "Add captions" }))).toBeUndefined();
    expect(taskRunKind(task("t", { instruction: "Look in skills/dialogue-pass for the rule" }))).toBeUndefined();
    expect(taskRunKind(task("t", { instruction: "Make it bigger", context: { editIndex: 2 } }))).toBeUndefined();
  });

  it("shows what the person said, not the instruction Scarlet expanded it into", () => {
    expect(requestText(task("t", { instruction: "History…\nRequest: tighter", context: { message: "tighter" } }))).toBe("tighter");
    expect(requestText(task("t", { instruction: "Tighten the intro" }))).toBe("Tighten the intro");
  });
});

describe("buildThreads", () => {
  const only = (source: Partial<Parameters<typeof buildThreads>[0]>) => {
    const threads = buildThreads({ tasks: [], changes: [], notes: [], ...source });
    expect(threads).toHaveLength(1);
    return threads[0]!;
  };

  it("joins a request with the changes it made, its retry, its revision and the feedback between attempts", () => {
    const request = task("request", { changeIds: ["first"], retryTaskId: "retry", createdAt: at(0) });
    const retry = task("retry", { createdAt: at(3) });
    const revision = task("revision", { kind: "revise", context: { changeId: "first" }, createdAt: at(4) });
    const first = change("first", { state: "revising", createdAt: at(1) });
    const second = change("second", { noteIds: ["feedback"], createdAt: at(5), updatedAt: at(6) });
    const feedback = Note.parse({ id: "feedback", projectId: "p", version: "v1", time: 3, text: "Shorter", author: { type: "human", name: "Editor" }, changeId: "first" });
    const thread = only({ tasks: [revision, retry, request], changes: [second, first], notes: [feedback] });
    expect(thread).toMatchObject({ id: "request", title: "Do request", status: "needs_you", needs: "decision", createdAt: at(0), updatedAt: at(6),
      author: { type: "human", name: "Editor" } });
    expect(thread.tasks.map(t => t.id)).toEqual(["request", "retry", "revision"]);
    expect(thread.changes.map(c => c.id)).toEqual(["first", "second"]);
    expect(thread.latest?.id).toBe("second");
  });

  it("keeps transcriptions and skill edits out, and unrelated requests apart", () => {
    const threads = buildThreads({ notes: [], changes: [change("a", { taskId: "one" })],
      tasks: [task("one"), task("two"), task("words", { kind: "transcribe" }), task("skill", { kind: "skill_edit" })] });
    expect(threads.map(t => [t.id, t.tasks.map(x => x.id), t.changes.map(x => x.id)])).toEqual([["one", ["one"], ["a"]], ["two", ["two"], []]]);
  });

  it("leaves a ⌘Z that took a put-back out again in no request of its own", () => {
    const human = { type: "human", name: "Editor" };
    const rejected = change("rejected", { threadId: "one", rejects: true, state: "approved", author: human, description: "Rejected · Shortened a pause",
      fromVersion: "v1", toVersion: "v2", createdAt: at(2) });
    const undo = change("undo", { state: "approved", author: human, description: "Undo · Rejected · Shortened a pause",
      fromVersion: "v2", toVersion: "v3", revertsVersion: "v2", createdAt: at(3) });
    const threads = buildThreads({ notes: [], tasks: [task("one", { changeIds: ["made"], context: { threadId: "one" } })],
      changes: [change("made", { state: "approved", createdAt: at(1) }), rejected, undo] });
    expect(threads.map(t => [t.id, t.changes.map(x => x.id)])).toEqual([["one", ["made", "rejected"]]]);
  });

  it("names a thread by what was asked, a first cut as the first edit, and an older proposal by its description", () => {
    expect(only({ tasks: [task("t", { context: { message: "Make first cut" } })] }).title).toBe("First edit");
    expect(only({ tasks: [task("t", { instruction: "Expanded", context: { message: "tighter" } })] }).title).toBe("tighter");
    expect(only({ changes: [change("c", { description: "Optional dialogue cuts · 1.00 s: Retake" })] })).toMatchObject({ id: "c", title: "Optional dialogue cuts are ready to review." });
    // A proposal that predates its first linked task, the editor's revision, keeps its own id and title.
    const legacy = only({ changes: [change("c", { createdAt: at(0) })], tasks: [task("rev", { kind: "revise", context: { changeId: "c" }, createdAt: at(2) })] });
    expect(legacy).toMatchObject({ id: "c", title: "Change c" });
    // A follow-up change saved with threadId matching an earlier task's or change's id stays in that same thread.
    const sameLegacy = only({ changes: [change("c", { state: "approved", createdAt: at(0) }), change("adj", { state: "approved", threadId: "c", createdAt: at(1) })] });
    expect(sameLegacy.changes.map(c => c.id)).toEqual(["c", "adj"]);
    const sameTask = only({ tasks: [task("t", { createdAt: at(0) })], changes: [change("c", { state: "approved", taskId: "t", createdAt: at(1) }), change("adj", { state: "approved", threadId: "t", createdAt: at(2) })] });
    expect(sameTask.changes.map(c => c.id)).toEqual(["c", "adj"]);
  });

  it("says what a thread is waiting on", () => {
    const status = (source: Partial<Parameters<typeof buildThreads>[0]>) => { const t = only(source); return t.needs ? `${t.status}:${t.needs}` : t.status; };
    const made = (state: string, fields: Record<string, unknown> = {}) => change("c", { taskId: "t", state, ...fields });
    expect(status({ tasks: [task("t", { state: "waiting_for_user", question: "Keep the intro?" })] })).toBe("needs_you:question");
    expect(status({ tasks: [task("t", { state: "running" })] })).toBe("working");
    expect(status({ tasks: [task("t", { state: "queued" })] })).toBe("working");
    expect(status({ tasks: [task("t")], changes: [made("rendering")] })).toBe("working");
    expect(status({ tasks: [task("t")], changes: [made("ready")] })).toBe("needs_you:decision");
    expect(status({ tasks: [task("t")], changes: [made("failed")] })).toBe("needs_you:failed");
    expect(status({ tasks: [task("t")], changes: [made("approved")] })).toBe("done");
    expect(status({ tasks: [task("t")], changes: [made("rejected")] })).toBe("closed");
    expect(status({ tasks: [task("t")] })).toBe("closed");
    // A run that failed before saving anything, or was stopped, can be picked up again.
    expect(status({ tasks: [task("t", { state: "failed" })] })).toBe("needs_you:task_failed");
    expect(status({ tasks: [task("t", { state: "failed", interrupted: true })] })).toBe("needs_you:interrupted");
    // One that was already retried is the retry's to report.
    expect(status({ tasks: [task("t", { state: "failed", retryTaskId: "again", createdAt: at(0) }), task("again", { state: "running", createdAt: at(1) })] })).toBe("working");
    // A stopped pass whose staged cuts are ready asks for the decision, not a resume.
    expect(status({ tasks: [task("t", { state: "failed", interrupted: true })], changes: [made("ready")] })).toBe("needs_you:decision");
    // A change left marked as revising after its revision ended is no longer being worked on.
    const revision = (state: string) => task("rev", { kind: "revise", state, context: { changeId: "c" }, createdAt: at(2) });
    expect(status({ tasks: [task("t"), revision("running")], changes: [made("revising")] })).toBe("working");
    expect(status({ tasks: [task("t"), revision("done")], changes: [made("revising")] })).toBe("closed");
  });

  it("asks for a decision while a pass still runs, once it has a finished call for the editor", () => {
    const running = task("t", { state: "running" });
    const staged = (fields: Record<string, unknown>) => change("c", { taskId: "t", intent: "suggestion", ...fields });
    const reasons = [{ start: 1, end: 2, reason: "Retake" }, { start: 5, end: 6, reason: "Pause" }];
    const assessed = (verdict: string, index: number) => ({ index, start: 1, end: 2, verdict, reason: "Looked" });
    const needs = (fields: Record<string, unknown>, run = running) => only({ tasks: [run], changes: [staged(fields)] }).needs;
    expect(needs({ cutReasons: reasons, cutAssessments: [assessed("cut", 0), assessed("ask", 1)] })).toBe("decision");
    expect(needs({ cutReasons: reasons, cutAssessments: [assessed("cut", 0)] })).toBeUndefined();
    expect(needs({ cutReasons: reasons, cutAssessments: [{ ...assessed("ask", 0), provisional: true }] })).toBeUndefined();
    expect(needs({ cutReasons: reasons, cutAssessments: [assessed("cut", 0), assessed("keep", 1)] })).toBeUndefined();
    // A run asked to review every cut itself doesn't hand any to the editor until it is done.
    expect(needs({ cutReasons: reasons }, task("t", { state: "running", context: { reviewAllCuts: true } }))).toBeUndefined();
    expect(needs({ cutReasons: reasons, intent: "requested" })).toBeUndefined();
  });

  it("counts one decision per thread that hasn't been filed since it last changed", () => {
    const source = { notes: [], tasks: [task("one"), task("two"), task("three", { state: "running" })],
      changes: [change("a", { taskId: "one" }), change("a2", { taskId: "one", createdAt: at(2) }), change("b", { taskId: "two" }), change("c", { taskId: "three", state: "rendering" })] };
    expect(countReviewDecisions(source)).toBe(2);
    const [one] = buildThreads(source);
    expect(countReviewDecisions(source, { [one!.id]: threadRevision(one!) })).toBe(1);
    // Filed before its latest attempt arrived: it counts again.
    expect(countReviewDecisions(source, { [one!.id]: threadRevision({ ...one!, changes: one!.changes.slice(0, 1) }) })).toBe(2);
  });

  it("keeps a sent-back call out of the project count when a later part moves it to another time and slot", () => {
    const staged = (index: number, start: number, askOrder: number) => ({ index, start, end: start + 1, verdict: "ask" as const, reason: "Retake", askOrder });
    const old = [staged(0, 1, 2), staged(1, 20, 1)];
    const current = [staged(0, 5, 1), staged(1, 25, 2)];
    const before = pass({ id: "before", state: "rejected", replacedBy: "pass", cutReasons: old, cutAssessments: old, createdAt: at(0) });
    const after = pass({ fromVersion: "moved", cutReasons: current, cutAssessments: current });
    const revision = task("revision", { state: "queued", context: { threadId: "request", changeId: "before", cutIndex: 1 }, createdAt: at(3) });
    expect(countReviewDecisions({ notes: [], tasks: [task("run"), revision], changes: [before, after] })).toBe(1);
  });

  it("counts what the chat counts: a pass's calls that still wait, and a question as one", () => {
    const reasons = Array.from({ length: 8 }, (_, i) => ({ start: i * 10, end: i * 10 + 1, reason: "Retake" }));
    const looked = (index: number, verdict: string) => ({ index, start: index * 10, end: index * 10 + 1, verdict, reason: "Looked" });
    const called = (index: number, choice: string) => ({ index, start: index * 10, end: index * 10 + 1, choice });
    // Scarlet asks about five of the eight staged cuts and is sure of the rest.
    const assessed = reasons.map((_, i) => looked(i, i < 5 ? "ask" : "cut"));
    const run = (fields: Record<string, unknown> = {}) => task("run", fields);
    const count = (staging: Task, fields: Record<string, unknown> = {}, more: Task[] = []) =>
      countReviewDecisions({ notes: [], tasks: [staging, ...more], changes: [pass({ cutReasons: reasons, cutAssessments: assessed, ...fields })] });
    expect(count(run())).toBe(5);
    // A call the editor has made, or sent back for revision, no longer waits on them.
    expect(count(run(), { cutChoices: [called(0, "cut"), called(3, "keep")] })).toBe(3);
    const revision = (state: string) => task("revision", { kind: "revise", state, context: { threadId: "request", changeId: "pass", cutIndex: 1 }, createdAt: at(3) });
    expect(count(run(), { cutChoices: [called(0, "cut")] }, [revision("queued")])).toBe(3);
    // A revision sent while the pass still ran names the part the editor saw then. The pass has saved its next part
    // since, which took that one's place: the revision is about the same cut there, so that call waits on Scarlet.
    const earlier = change("part1", { intent: "suggestion", threadId: "request", taskId: "run", state: "rejected", replacedBy: "pass", cutReasons: reasons.slice(0, 5), createdAt: at(0) });
    const sentEarlier = task("revision", { kind: "edit", state: "queued", context: { threadId: "request", changeId: "part1", cutIndex: 2 }, createdAt: at(3) });
    expect(countReviewDecisions({ notes: [], tasks: [run(), sentEarlier], changes: [earlier, pass({ cutReasons: reasons, cutAssessments: assessed })] })).toBe(4);
    // The pass stays open, with its other calls, while that revision runs.
    expect(count(run(), { state: "revising" }, [revision("running")])).toBe(4);
    // While Scarlet still works on the pass, a staged cut it hasn't checked isn't a call yet.
    expect(count(run({ state: "running" }), { cutAssessments: assessed.slice(0, 2) })).toBe(2);
    expect(count(run({ state: "running" }), { cutAssessments: [] })).toBe(0);
    // A pass that stopped early hands over the staged cuts it never checked.
    expect(count(run({ state: "failed", interrupted: true }), { cutAssessments: assessed.slice(0, 2) })).toBe(8);
    expect(count(run({ state: "cancelled" }), { cutAssessments: [looked(0, "ask"), looked(1, "cut")], cutChoices: [called(5, "keep")] })).toBe(6);
    // So does a pass that finished without checking them: nobody else will.
    expect(count(run(), { cutAssessments: assessed.slice(0, 2) })).toBe(8);
    expect(count(run(), { cutAssessments: [] })).toBe(8);
    // The run is found through a revision that replaced the pass, and at its latest attempt.
    const replaced = change("first", { intent: "suggestion", threadId: "request", taskId: "run", state: "revising", cutReasons: reasons, createdAt: at(0) });
    const revised = task("revision", { kind: "revise", context: { threadId: "request", changeId: "first", cutIndex: 1 }, changeIds: ["pass"], createdAt: at(3) });
    const stoppedThenRevised = (staging: Task[]) => countReviewDecisions({ notes: [], tasks: [...staging, revised],
      changes: [replaced, pass({ taskId: "revision", cutReasons: reasons, cutAssessments: assessed.slice(0, 2), createdAt: at(4) })] });
    expect(stoppedThenRevised([run({ state: "failed", interrupted: true })])).toBe(8);
    const again = (state: string) => task("again", { state, context: { threadId: "request" }, createdAt: at(2) });
    expect(stoppedThenRevised([run({ state: "failed", interrupted: true, retryTaskId: "again" }), again("running")])).toBe(2);
    expect(stoppedThenRevised([run({ state: "failed", interrupted: true, retryTaskId: "again" }), again("done")])).toBe(8);
    // Every call made and the pass not applied yet: the one decision to apply it, as for any other suggestion.
    expect(count(run(), { cutChoices: [0, 1, 2, 3, 4].map(i => called(i, "cut")) })).toBe(1);
    // A question counts as one, beside the calls.
    const question = task("ask", { state: "waiting_for_user", question: "Keep the intro?", createdAt: at(5) });
    expect(countReviewDecisions({ notes: [], changes: [], tasks: [question] })).toBe(1);
    expect(count(run(), {}, [question])).toBe(6);
  });

  it("counts unkept flagged applied edits, flags, and to-do markers beside open pass calls, and drops them once kept, revised, or superseded", () => {
    const run = task("run", { state: "done", context: { threadId: "request", branch: "main" }, createdAt: at(0) });
    const flagAt = at(2);
    const flaggedEdit = change("c_edit", {
      state: "approved", threadId: "request", taskId: "run", createdAt: at(1),
      timelineEdits: [
        { label: "Opening take", range: { start: 0, end: 5 }, check: "Check which opening you want." },
        { label: "Safe zoom", range: { start: 10, end: 12 } },
      ],
    });
    const flaggedCut = change("c_cut", {
      state: "approved", threadId: "request", taskId: "run", createdAt: at(1),
      timelineEdits: [{ label: "Trimmed restart", range: { start: 20, end: 21 } }],
      flags: [{ spot: 0, check: "Listen for the splice.", taskId: "run", at: flagAt }],
    });
    const todoMarkers = change("c_todo", {
      state: "approved", threadId: "request", taskId: "run", createdAt: at(1),
      timelineEdits: [
        { label: "Sponsor segment", range: { start: 40, end: 40 } },
        { label: "Closing video", range: { start: 50, end: 50 } },
      ],
      ops: [
        { op: "addMarker", marker: { id: "m_sponsor", time: 40, kind: "todo", text: "Add sponsor segment.", resolved: false } },
        { op: "addMarker", marker: { id: "m_outro", time: 50, kind: "todo", text: "Add closing video.", resolved: false } },
      ],
    });
    const openCall = pass({
      taskId: "run", createdAt: at(2),
      cutReasons: [{ start: 30, end: 31, reason: "Retake" }],
      cutAssessments: [{ index: 0, start: 30, end: 31, verdict: "ask", reason: "Check retake", askOrder: 1 }],
    });

    // 1 flagged edit + 1 flagged cut + 2 to-do markers + 1 open call = 5 (safe zoom excluded).
    expect(countReviewDecisions({ notes: [], tasks: [run], changes: [flaggedEdit, flaggedCut, todoMarkers, openCall] })).toBe(5);

    // Keeping one edit, the flagged cut (matching its recheck timestamp), and one to-do marker leaves 2.
    const keptEdit = { ...flaggedEdit, kept: [{ spot: 0, threadId: "request", at: at(3) }] };
    const keptCut = { ...flaggedCut, kept: [{ spot: 0, threadId: "request", at: at(3), recheck: flagAt }] };
    const keptTodo = { ...todoMarkers, kept: [{ spot: 0, threadId: "request", at: at(3) }] };
    expect(countReviewDecisions({ notes: [], tasks: [run], changes: [keptEdit, keptCut, keptTodo, openCall] })).toBe(2);

    // An unlisted todo marker saved alongside a clip edit counts as waiting for review until kept.
    const mixedClipAndTodo = change("c_mixed", {
      state: "approved", threadId: "request", taskId: "run", createdAt: at(1),
      timelineEdits: [{ label: "Placed sponsor segue", range: { start: 30, end: 38 } }],
      ops: [
        { op: "rippleInsertGap", at: 30, duration: 8 },
        { op: "addMarker", marker: { id: "m_mixed_sponsor", time: 38, kind: "todo", text: "Drop sponsor clip here.", resolved: false } },
      ],
    });
    expect(countReviewDecisions({ notes: [], tasks: [run], changes: [mixedClipAndTodo] })).toBe(1);
    expect(countReviewDecisions({
      notes: [],
      tasks: [run],
      changes: [{ ...mixedClipAndTodo, kept: [{ spot: 1, threadId: "request", at: at(3) }] }],
    })).toBe(0);

    // Sending a flagged edit back for revision moves it to Working (0), and when that revision asks a question it counts once (not twice).
    const revisingEdit = task("rev_edit", { kind: "revise", state: "running", context: { threadId: "request", branch: "main", changeId: "c_edit", editIndex: 0 }, createdAt: at(3) });
    expect(countReviewDecisions({ notes: [], tasks: [run, revisingEdit], changes: [flaggedEdit] })).toBe(0);
    const askingEdit = { ...revisingEdit, state: "waiting_for_user" as const, question: "Which opening?" };
    expect(countReviewDecisions({ notes: [], tasks: [run, askingEdit], changes: [flaggedEdit] })).toBe(1);

    // When two parallel tasks in one thread both wait on questions, thread.question picks the one asked first.
    const earlierTaskLaterAsk = task("rev_1", {
      kind: "revise", state: "waiting_for_user", question: "Asked second?",
      createdAt: at(1), questionAt: at(10), context: { threadId: "request", branch: "main" },
    });
    const laterTaskEarlierAsk = task("rev_2", {
      kind: "revise", state: "waiting_for_user", question: "Asked first?",
      createdAt: at(2), questionAt: at(8), context: { threadId: "request", branch: "main" },
    });
    const [multiAskThread] = buildThreads({ notes: [], tasks: [run, earlierTaskLaterAsk, laterTaskEarlierAsk], changes: [] });
    expect(multiAskThread?.question?.id).toBe("rev_2");
    // Both wait on the editor, so both count.
    expect(countReviewDecisions({ notes: [], tasks: [run, earlierTaskLaterAsk, laterTaskEarlierAsk], changes: [] })).toBe(2);

    // A later change that removes a to-do marker supersedes it so it no longer counts.
    const resolvedMarker = change("c_resolve", {
      state: "approved", threadId: "request", taskId: "run", createdAt: at(4),
      ops: [{ op: "removeMarker", markerId: "m_sponsor" }],
    });
    expect(countReviewDecisions({ notes: [], tasks: [run], changes: [todoMarkers, resolvedMarker] })).toBe(1);

    // Branch scoping keeps edits/calls on "main" out of "short 1" when viewing "short 1".
    const shortRun = task("short_run", { state: "done", context: { threadId: "short_thr", branch: "short 1" }, createdAt: at(5) });
    const shortSafe = change("c_short", {
      state: "approved", threadId: "short_thr", taskId: "short_run", createdAt: at(6),
      timelineEdits: [{ label: "Tight cut", range: { start: 0, end: 1 } }],
    });
    const bothBranches = { notes: [], tasks: [run, shortRun], changes: [flaggedEdit, flaggedCut, todoMarkers, openCall, shortSafe] };
    expect(countReviewDecisions(bothBranches, undefined, { branch: "main" })).toBe(5);
    expect(countReviewDecisions(bothBranches, undefined, { branch: "short 1" })).toBe(0);

    // An unkept edit owned by one thread and also flagged by another thread counts once, and drops to 0 while being revised.
    const otherRun = task("other_run", { state: "done", context: { threadId: "other_request", branch: "main" }, createdAt: at(1) });
    const crossFlagged = {
      ...flaggedEdit,
      flags: [{ spot: 0, check: "Speaker stays shifted left.", taskId: otherRun.id, at: at(4) }],
    };
    expect(countReviewDecisions({ notes: [], tasks: [run, otherRun], changes: [crossFlagged] })).toBe(1);
    const revisingCrossFlagged = task("rev_cross", {
      kind: "revise", state: "running",
      context: { threadId: "request", branch: "main", changeId: flaggedEdit.id, editIndex: 0 },
      createdAt: at(5),
    });
    expect(countReviewDecisions({ notes: [], tasks: [run, otherRun, revisingCrossFlagged], changes: [crossFlagged] })).toBe(0);
  });
});

describe("callNumbers", () => {
  const ask = (index: number, askOrder?: number) => ({ index, start: index, end: index + 0.5, verdict: "ask" as const, reason: "Check it.", ...(askOrder && { askOrder }) });
  const numbers = (map: Map<number, number>) => [...map].sort(([a], [b]) => a - b);

  it("numbers Scarlet's asks in the order it made them, so a later ask earlier in the video comes after", () => {
    expect(numbers(callNumbers({ cutAssessments: [ask(3, 1), ask(7, 2)] }, 9, false))).toEqual([[3, 1], [7, 2]]);
    expect(numbers(callNumbers({ cutAssessments: [ask(1, 3), ask(3, 1), ask(7, 2)] }, 9, false))).toEqual([[1, 3], [3, 1], [7, 2]]);
  });

  it("numbers the cuts a pass never checked after its asks, in timeline order, once its run is over", () => {
    const pass = { cutAssessments: [{ ...ask(0), provisional: true as const }, ask(3, 1), { ...ask(5), verdict: "cut" as const }, ask(7, 2)] };
    expect(numbers(callNumbers(pass, 9, false))).toEqual([[3, 1], [7, 2]]);
    expect(numbers(callNumbers(pass, 9, true))).toEqual([[0, 3], [1, 4], [2, 5], [3, 1], [4, 6], [6, 7], [7, 2], [8, 8]]);
  });

  it("reserves a decided call’s number after a revision keeps its footage", () => {
    const pass = { cutAssessments: [{ ...ask(2, 1), verdict: "keep" as const }, ask(3, 2)],
      cutChoices: [{ index: 2, start: 2, end: 2.5, choice: "keep" as const }] };
    expect(numbers(callNumbers(pass, 4, false))).toEqual([[2, 1], [3, 2]]);
  });

  it("numbers asks saved before the engine numbered them by their place in the video, after the ones it did", () => {
    expect(numbers(callNumbers({ cutAssessments: [ask(2), ask(4, 1), ask(6)] }, 7, false))).toEqual([[2, 2], [4, 1], [6, 3]]);
  });
});

describe("reuseThreads", () => {
  const edit = task("ask", { state: "done", changeIds: ["c1"] });
  const other = task("other", { state: "running", createdAt: at(3) });
  const made = change("c1", { taskId: "ask", state: "approved" });
  const transcribing = (progress: number) => task("tx", { kind: "transcribe", state: "running", progress: { stage: "transcribing", fraction: progress } });

  it("keeps every thread, and the list, when only a transcription moved on", () => {
    const first = buildThreads({ changes: [made], tasks: [edit, other, transcribing(0.1)], notes: [] });
    const next = buildThreads({ changes: [made], tasks: [edit, other, transcribing(0.2)], notes: [] });
    // Built anew, the threads are new objects that say the same.
    expect(next).toEqual(first);
    expect(next[0]).not.toBe(first[0]);
    const kept = reuseThreads(first, next);
    expect(kept).toBe(first);
    expect(kept.every((thread, i) => thread === first[i])).toBe(true);
  });

  it("gives the thread whose task changed anew and keeps the others", () => {
    const first = buildThreads({ changes: [made], tasks: [edit, other], notes: [] });
    const later = { ...other, state: "done" as const, finishedAt: at(4) };
    const next = buildThreads({ changes: [made], tasks: [edit, later], notes: [] });
    const kept = reuseThreads(first, next);
    expect(kept).not.toBe(first);
    expect(kept).toEqual(next);
    const ask = (list: typeof kept) => list.find(t => t.id === "ask")!;
    const asked = (list: typeof kept) => list.find(t => t.id === "other")!;
    expect(ask(kept)).toBe(ask(first));
    expect(asked(kept)).toBe(asked(next));
    expect(asked(kept).tasks[0]!.state).toBe("done");
  });

  it("takes the new list when threads come or go, and with nothing before", () => {
    const first = buildThreads({ changes: [made], tasks: [edit], notes: [] });
    const next = buildThreads({ changes: [made], tasks: [edit, other], notes: [] });
    const kept = reuseThreads(first, next);
    expect(kept).toHaveLength(2);
    expect(kept.find(t => t.id === "ask")).toBe(first[0]);
    expect(reuseThreads(undefined, next)).toBe(next);
    expect(reuseThreads(next, first)[0]).toBe(next.find(t => t.id === "ask"));
  });

  it("doesn't keep a thread whose change is a new object, even with the same words", () => {
    const first = buildThreads({ changes: [made], tasks: [edit], notes: [] });
    const next = buildThreads({ changes: [{ ...made }], tasks: [edit], notes: [] });
    expect(reuseThreads(first, next)[0]).toBe(next[0]);
  });
});

describe("archivedMixName", () => {
  it("detects and strips the retired suffix while leaving ordinary mix names intact", () => {
    const retired = archivedMixName("Vertical Short (v1)");
    expect(isArchivedMixName(retired)).toBe(true);
    expect(unarchivedMixName(retired)).toBe("Vertical Short (v1)");
    expect(isArchivedMixName("Vertical Short (deleted)")).toBe(false);
    expect(unarchivedMixName("Vertical Short (deleted)")).toBe("Vertical Short (deleted)");
  });
});
