// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { ADD_MESSAGE, CREATED_MIX_OFFER, REJECT_MESSAGE, Task, type Thread } from "@scarlet/shared";
import { conversationRow, indexThreadsByRun } from "./Conversations";

const task = Task.parse({
  id: "request", projectId: "project", kind: "edit", agent: "claude", state: "done",
  createdBy: { type: "human", name: "Editor" }, instruction: "Explain inference",
  summary: "Using a trained model.", finishedAt: "2026-12-04T10:01:00.000Z",
});
function thread(...tasks: Task[]): Thread {
  return { id: "request", title: task.instruction, tasks, changes: [], status: "closed", createdAt: "", updatedAt: "" };
}

describe("conversation rows", () => {
  it("routes resumed work to the first matching thread, including attempts still queued", () => {
    const resumed = { ...task, id: "attempt", state: "queued" as const, resumeRootId: task.id };
    const first = thread(resumed);
    const second = { ...thread(task, { ...task, id: "another" }), id: "second" };
    const byRun = indexThreadsByRun([first, second], t => t.resumeRootId ?? t.id);
    expect(byRun.get(task.id)).toBe(first);
    expect(byRun.get("another")).toBe(second);
    expect(byRun.get("missing")).toBeUndefined();
  });

  it("recognizes edit-free replies, including questions about an edit, and omits completed edit runs and empty results", () => {
    expect(conversationRow(thread(task))?.status).toBe("New reply");
    expect(conversationRow(thread({ ...task, context: { changeId: "cut", editIndex: 0 } }))?.status).toBe("New reply");
    expect(conversationRow(thread({ ...task, changeIds: ["saved"] }))).toBeUndefined();
    expect(conversationRow({ ...thread(task), changes: [{ id: "saved", taskId: task.id } as never] })).toBeUndefined();
    expect(conversationRow(thread({ ...task, summary: null }))).toBeUndefined();
  });

  it("keeps a timed edit-free reply visible until Done and clears it if a whole-video follow-up saves edits", () => {
    const review = { ...task, kind: "note" as const, context: { time: 450 } };
    const row = conversationRow(thread(review))!;
    expect(row).toMatchObject({ section: "you", status: "New reply", at: 450, answerTime: "7:30", answerRun: task.id, replyText: "Using a trained model." });
    const filed = { answer: row.answer!, done: true };
    expect(conversationRow(thread(review), filed)?.section).toBe("done");
    const edited = { ...task, id: "edited", changeIds: ["saved"], summary: "Applied the fix." };
    expect(conversationRow(thread(review, edited))).toBeUndefined();
  });

  it.each([ADD_MESSAGE, REJECT_MESSAGE])("doesn't treat a card's %s action as a new message", message => {
    const action = { ...task, context: { changeId: "cut", editIndex: 0, message }, changeIds: ["saved"] };
    expect(conversationRow(thread(action))).toBeUndefined();
  });

  it("reopens the conversation when a parallel edit-free reply finishes after a newer reply was filed", () => {
    const early = { ...task, id: "first", context: { changeId: "clip", editIndex: 0 }, state: "running" as const, finishedAt: undefined };
    const later = { ...task, id: "second", context: { changeId: "clip", editIndex: 1 } };
    const filed = { answer: conversationRow(thread(early, later))!.answer!, done: true };
    const finished = { ...early, state: "done" as const, finishedAt: "2026-12-04T10:02:00.000Z" };
    expect(conversationRow(thread(finished, later), filed)).toMatchObject({ section: "you", status: "New reply", answerRun: early.id });
  });

  it("keeps the last reply if a follow-up is cancelled, and only applies Done to that reply", () => {
    const answer = conversationRow(thread(task))!.answer!;
    const receipt = { answer, done: true };
    const follow = { ...task, id: "follow", instruction: "Give an example" };
    expect(conversationRow(thread(task, { ...follow, state: "cancelled" }), receipt)?.section).toBe("done");
    expect(conversationRow(thread(task, follow), receipt)).toMatchObject({ section: "you", status: "New reply" });
    expect(conversationRow(thread(task), { answer, done: false })).toMatchObject({ section: "you", status: undefined });
  });

  it("leaves running work in Working and distinguishes a question from Scarlet", () => {
    const active = { ...task, state: "running" as const };
    expect(conversationRow({ ...thread(active), active })).toBeUndefined();
    const question = { ...task, state: "waiting_for_user" as const, question: "Keep the opening?" };
    expect(conversationRow({ ...thread(question), question })).toMatchObject({ section: "you", status: "Needs your answer" });
  });

  it("says an edit whose version couldn't be prepared couldn't finish, rather than asking for a review", () => {
    expect(conversationRow({ ...thread(task), needs: "failed" })).toMatchObject({ section: "you", status: "Couldn’t finish" });
    expect(conversationRow({ ...thread(task), needs: "decision" })).toMatchObject({ section: "you", status: "Suggested edit" });
  });

  it("lets a request that couldn't finish move to Done until something new happens in it", () => {
    const failed = { ...thread({ ...task, state: "failed" as const }), needs: "task_failed" as const, updatedAt: "2026-12-04T10:02:00.000Z" };
    const row = conversationRow(failed)!;
    expect(row).toMatchObject({ section: "you", status: "Couldn’t finish" });
    const receipt = { answer: row.setback!, done: true };
    expect(conversationRow(failed, receipt)?.section).toBe("done");
    expect(conversationRow(failed, receipt)?.status).toBeUndefined();
    expect(conversationRow({ ...failed, updatedAt: "2026-12-04T10:05:00.000Z" }, receipt)).toMatchObject({ section: "you" });
  });

  it("labels threads that created a new mix in the Edits list, even without a text reply, and keeps the label after reading or Done", () => {
    const makeShort = { ...task, id: "short", instruction: "/short", summary: null, reply: undefined };
    const mixCtx = {
      events: {
        short: [{
          id: "ev1",
          taskId: "short",
          type: "log" as const,
          text: "Created mix “Vertical Short”",
          data: { kind: "editor_progress", offer: CREATED_MIX_OFFER, branch: "Vertical Short", branchId: "br_short", aspect: "9:16" },
        }],
      },
      allTasks: [makeShort],
      branches: [{ name: "main", branchId: "br_main", head: "v1" }, { name: "Vertical Short", branchId: "br_short", head: "v1" }],
      activeBranch: "main",
      editingPaused: false,
    };
    const unread = conversationRow(thread(makeShort), undefined, false, mixCtx)!;
    expect(unread).toMatchObject({ section: "you", status: "New reply", subtitle: "Created mix · Vertical Short" });
    const read = conversationRow(thread(makeShort), { answer: unread.answer!, done: false }, false, mixCtx)!;
    expect(read).toMatchObject({ section: "you", status: undefined, subtitle: "Created mix · Vertical Short" });
    const filed = conversationRow(thread(makeShort), { answer: unread.answer!, done: true }, false, mixCtx)!;
    expect(filed).toMatchObject({ section: "done", status: undefined, subtitle: "Created mix · Vertical Short" });
  });
});
