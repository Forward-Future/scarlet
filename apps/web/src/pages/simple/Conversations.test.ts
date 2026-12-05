// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { ADD_MESSAGE, REJECT_MESSAGE, Task, type Thread } from "@scarlet/shared";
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

  it("recognizes answers, including a question about an edit, and ignores empty results", () => {
    expect(conversationRow(thread(task))?.status).toBe("New answer");
    expect(conversationRow(thread({ ...task, context: { changeId: "cut", editIndex: 0 } }))?.status).toBe("New answer");
    expect(conversationRow(thread({ ...task, summary: null }))).toBeUndefined();
  });

  it("keeps a timed review request visible when the answer also saved an edit", () => {
    const review = { ...task, kind: "note" as const, context: { time: 450 }, changeIds: ["marker"] };
    const row = conversationRow(thread(review))!;
    expect(row).toMatchObject({ section: "you", answerTime: "7:30", answerRun: task.id });
    const filed = { answer: row.answer!, done: true };
    expect(conversationRow(thread(review), filed)?.section).toBe("done");
    const revision = { ...task, id: "revision", summary: null, changeIds: ["update"],
      context: { changeId: "marker", editIndex: 0, time: 452, message: "Show the screen here" } };
    expect(conversationRow(thread(review, revision), filed)).toMatchObject({
      section: "you", answerRun: revision.id, answerTime: "7:32", thread: { title: revision.context.message },
    });
  });

  it("tells a written answer from an edit saved without words, so a read row can say which it was", () => {
    expect(conversationRow(thread(task))?.replied).toBe(true);
    const silent = { ...task, summary: null, changeIds: ["saved"], context: { changeId: "cut", editIndex: 0, message: "Shorter" } };
    expect(conversationRow(thread(silent))).toMatchObject({ status: "Edit updated", replied: false });
  });

  it.each([ADD_MESSAGE, REJECT_MESSAGE])("doesn't treat a card's %s action as a new message", message => {
    const action = { ...task, context: { changeId: "cut", editIndex: 0, message }, changeIds: ["saved"] };
    expect(conversationRow(thread(action))).toBeUndefined();
  });

  it("reopens the conversation when a parallel request finishes after a newer message was filed", () => {
    const early = { ...task, id: "first", context: { changeId: "clip", editIndex: 0 }, state: "running" as const, finishedAt: undefined };
    const later = { ...task, id: "second", context: { changeId: "clip", editIndex: 1 } };
    const filed = { answer: conversationRow(thread(early, later))!.answer!, done: true };
    const finished = { ...early, state: "done" as const, finishedAt: "2026-12-04T10:02:00.000Z", changeIds: ["fresh"] };
    expect(conversationRow(thread(finished, later), filed)).toMatchObject({ section: "you", answerRun: early.id });
  });

  it("keeps the last answer if a follow-up is cancelled, and only applies Done to that answer", () => {
    const answer = conversationRow(thread(task))!.answer!;
    const receipt = { answer, done: true };
    const follow = { ...task, id: "follow", instruction: "Give an example" };
    expect(conversationRow(thread(task, { ...follow, state: "cancelled" }), receipt)?.section).toBe("done");
    expect(conversationRow(thread(task, follow), receipt)).toMatchObject({ section: "you", status: "New answer" });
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
    expect(conversationRow({ ...thread(task), needs: "decision" })).toMatchObject({ section: "you", status: "Review request" });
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
});
