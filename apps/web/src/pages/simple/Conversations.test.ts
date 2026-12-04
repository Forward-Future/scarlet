// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { Task, type Thread } from "@scarlet/shared";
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

  it("recognizes answers by the result, including a question about an edit, without duplicating edit summaries", () => {
    expect(conversationRow(thread(task))?.status).toBe("New answer");
    expect(conversationRow(thread({ ...task, context: { changeId: "cut", editIndex: 0 } }))?.status).toBe("New answer");
    expect(conversationRow(thread({ ...task, changeIds: ["saved"] }))).toBeUndefined();
    expect(conversationRow(thread({ ...task, summary: null }))).toBeUndefined();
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
});
