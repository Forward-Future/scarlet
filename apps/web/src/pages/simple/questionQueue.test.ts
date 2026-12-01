import { describe, expect, it } from "vitest";
import { Task, type TaskEvent } from "@scarlet/shared";
import { nextQuestionQueue } from "./questionQueue";

const makeTask = (id: string, fields: Record<string, unknown> = {}) =>
  Task.parse({
    id,
    projectId: "prj_1",
    kind: "edit",
    agent: "claude",
    instruction: `Edit ${id}`,
    createdBy: { type: "human", name: "Editor" },
    changeIds: [],
    ...fields,
  });

describe("nextQuestionQueue", () => {
  it("orders initial waiting questions earliest-asked first even when tasks arrive newest-first from the server", () => {
    const q1 = makeTask("t1", {
      state: "waiting_for_user",
      question: "How tight should I cut the intro?",
      questionAt: "2026-12-01T10:02:00.000Z",
      createdAt: "2026-12-01T10:00:00.000Z",
    });
    const q2 = makeTask("t2", {
      state: "waiting_for_user",
      question: "Which music mood fits the intro?",
      questionAt: "2026-12-01T10:03:00.000Z",
      createdAt: "2026-12-01T10:01:00.000Z",
    });
    // Server GET /projects/:id/tasks returns tasks ordered created_at DESC ([t2, t1]).
    const first = nextQuestionQueue(undefined, "prj_1\0main", [q2, q1]);
    expect(first.questions.map(t => t.id)).toEqual(["t1", "t2"]);
  });

  it("appends newly arriving questions to the end even if they precede existing questions in tasks or createdAt", () => {
    const tEarly = makeTask("t_early", {
      state: "running",
      createdAt: "2026-12-01T10:00:00.000Z",
      startedAt: "2026-12-01T10:00:01.000Z",
    });
    const tLate = makeTask("t_late", {
      state: "waiting_for_user",
      question: "Question asked first",
      createdAt: "2026-12-01T10:01:00.000Z",
      startedAt: "2026-12-01T10:01:01.000Z",
    });
    const step1 = nextQuestionQueue(undefined, "prj_1\0main", [tEarly, tLate]);
    expect(step1.questions.map(t => t.id)).toEqual(["t_late"]);

    // t_early asks a question second (without questionAt, and positioned ahead of t_late in tasks).
    const tEarlyAsking = { ...tEarly, state: "waiting_for_user" as const, question: "Question asked second" };
    const step2 = nextQuestionQueue(step1.state, "prj_1\0main", [tEarlyAsking, tLate]);
    expect(step2.questions.map(t => t.id)).toEqual(["t_late", "t_early"]);

    // Adding choices to t_late leaves it at the front of the queue.
    const tLateWithChoices = { ...tLate, questionChoices: ["Option A", "Option B"] };
    const step3 = nextQuestionQueue(step2.state, "prj_1\0main", [tEarlyAsking, tLateWithChoices]);
    expect(step3.questions.map(t => t.id)).toEqual(["t_late", "t_early"]);

    // A third question joins at the end too.
    const tThird = makeTask("t_third", {
      state: "waiting_for_user",
      question: "Question asked third",
      createdAt: "2026-12-01T09:59:00.000Z",
    });
    const step4 = nextQuestionQueue(step3.state, "prj_1\0main", [tThird, tEarlyAsking, tLateWithChoices]);
    expect(step4.questions.map(t => t.id)).toEqual(["t_late", "t_early", "t_third"]);

    // Answering t_late removes it and advances t_early to the front.
    const tLateAnswered = { ...tLateWithChoices, state: "queued" as const, question: null, questionChoices: undefined };
    const step5 = nextQuestionQueue(step4.state, "prj_1\0main", [tThird, tEarlyAsking, tLateAnswered]);
    expect(step5.questions.map(t => t.id)).toEqual(["t_early", "t_third"]);

    // If t_late later asks a brand-new question, it queues at the back behind t_early and t_third.
    const tLateSecondQuestion = { ...tLateAnswered, state: "waiting_for_user" as const, question: "Follow-up question" };
    const step6 = nextQuestionQueue(step5.state, "prj_1\0main", [tThird, tEarlyAsking, tLateSecondQuestion]);
    expect(step6.questions.map(t => t.id)).toEqual(["t_early", "t_third", "t_late"]);
  });

  it("queues a newly asked question behind the others even when it repeats the words of the previous one", () => {
    const first = makeTask("first", { state: "waiting_for_user", question: "Which take?" });
    const second = makeTask("second", { state: "waiting_for_user", question: "Which color?" });
    const original = nextQuestionQueue(undefined, "project", [first]);
    const stamped = { ...first, questionAt: "2026-12-01T10:00:00.000Z" };
    const withBoth = nextQuestionQueue(original.state, "project", [second, stamped]);
    expect(withBoth.questions.map(t => t.id)).toEqual(["first", "second"]);

    const repeated = { ...stamped, questionAt: "2026-12-01T10:01:00.000Z" };
    expect(nextQuestionQueue(withBoth.state, "project", [repeated, second]).questions.map(t => t.id))
      .toEqual(["second", "first"]);
  });

  it("falls back to task question event timestamps on initial load and resets on scope change", () => {
    const a = makeTask("a", { state: "waiting_for_user", question: "Asked second", createdAt: "2026-12-01T10:00:00.000Z" });
    const b = makeTask("b", { state: "waiting_for_user", question: "Asked first", createdAt: "2026-12-01T10:01:00.000Z" });
    const events: Record<string, TaskEvent[]> = {
      a: [{ type: "question", at: "2026-12-01T10:05:00.000Z", text: "Asked second" }],
      b: [{ type: "question", at: "2026-12-01T10:04:00.000Z", text: "Asked first" }],
    };
    const loaded = nextQuestionQueue(undefined, "prj_1\0main", [a, b], events);
    expect(loaded.questions.map(t => t.id)).toEqual(["b", "a"]);

    // Switching branches resets prior queue state.
    const otherBranch = nextQuestionQueue(loaded.state, "prj_1\0short 1", [a, b]);
    expect(otherBranch.questions.map(t => t.id)).toEqual(["a", "b"]);
  });
});
