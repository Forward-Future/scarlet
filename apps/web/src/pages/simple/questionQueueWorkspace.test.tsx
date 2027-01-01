// @vitest-environment happy-dom
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { Task } from "@scarlet/shared";
import { applyOps, planCutReview } from "@scarlet/timeline";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { buildThreads } from "../../lib/threads";
import { api } from "../../lib/client";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useHostsStore } from "../../stores/hosts";
import { useUiStore } from "../../stores/ui";
import { SimpleWorkspace } from "../SimpleWorkspace";
import { createWorkspaceHarness, makeProjectData, type MockDb, type ProjectStoreState, readyProjectState, stubWorkspaceApi } from "./simpleWorkspace.testkit";

const baseTask = { projectId: PRJ, kind: "edit" as const, agent: "claude" as const, createdBy: { type: "human" as const, name: "Editor" }, changeIds: [] };

describe("Workspace incoming question queue", () => {
  const env = createWorkspaceHarness({ hosts: true });

  async function mountWorkspace(
    db: MockDb,
    tasks: Task[],
    options: {
      changes?: ProjectData["changes"];
      hosts?: boolean;
      store?: Partial<ProjectStoreState>;
      beforeRender?: (head: string) => void;
      stubEmptyThreadEdits?: boolean;
    } = {},
  ) {
    const head = db.projects.find(p => p.id === PRJ)!.head!;
    let data = makeProjectData(db, { ...(options.changes && { changes: options.changes }), tasks });
    const answerTask = vi.fn().mockImplementation(async (taskId: string) => {
      data = { ...data, tasks: data.tasks.map(t => t.id === taskId ? { ...t, state: "queued" as const, question: null, questionAt: undefined, questionChoices: undefined } : t) };
      useProjectStore.setState({ current: data });
    });
    if (options.hosts) useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState(readyProjectState(data, { answerTask, ...options.store }));
    stubWorkspaceApi(db, options.stubEmptyThreadEdits !== false && !options.beforeRender ? { emptyThreadEdits: head } : undefined);
    options.beforeRender?.(head);

    await act(async () => env.root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    const updateTask = async (taskId: string, patch: Partial<Task>, flush = true) => {
      data = { ...data, tasks: data.tasks.map(t => t.id === taskId ? { ...t, ...patch } : t) };
      await act(async () => useProjectStore.setState({ current: data }));
      if (flush) await act(async () => {});
    };
    const askText = () => env.container.querySelector(".composer-ask-text")?.textContent;
    const askCount = () => env.container.querySelector(".composer-ask-count")?.textContent?.trim();
    return { answerTask, updateTask, askText, askCount };
  }

  it("keeps the active question in place when new questions arrive and adds them to the end of the queue", async () => {
    const db = buildDb();
    const t1 = Task.parse({
      ...baseTask, id: "task_q1", instruction: "Tighten the intro", state: "waiting_for_user",
      question: "How tight should I cut the intro?", questionChoices: ["Keep the setup", "Jump straight in"],
      createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z", questionAt: "2026-12-01T10:01:00.000Z",
    });
    const t2 = Task.parse({
      ...baseTask, id: "task_q2", instruction: "Add background music", state: "running",
      createdAt: "2026-12-01T10:00:10.000Z", startedAt: "2026-12-01T10:00:11.000Z",
    });
    const t3 = Task.parse({
      ...baseTask, id: "task_q3", instruction: "Add chapter titles", state: "running",
      createdAt: "2026-12-01T10:00:20.000Z", startedAt: "2026-12-01T10:00:21.000Z",
    });
    // Tasks ordered created_at DESC (as GET /projects/:id/tasks returns): newer t3, t2 precede t1.
    const { answerTask, updateTask, askText, askCount } = await mountWorkspace(db, [t3, t2, t1, ...db.tasks.filter(t => t.state === "done")]);

    expect(askText()).toBe("How tight should I cut the intro?");
    expect(askCount()).toBeUndefined();

    // Question 2 arrives from a newer task sitting earlier in `tasks` (and while the input is still empty).
    await updateTask("task_q2", {
      state: "waiting_for_user", question: "Which music mood fits?",
      questionChoices: ["Upbeat", "Calm"], questionAt: "2026-12-01T10:02:00.000Z",
    });
    // Stays on Question 1; Question 2 is queued behind it.
    expect(askText()).toBe("How tight should I cut the intro?");
    expect(askCount()).toBe("· 1 of 2");

    // Question 3 arrives too: still stays on Question 1, now 1 of 3.
    await updateTask("task_q3", {
      state: "waiting_for_user", question: "Keep chapter cards short?",
      questionChoices: ["Short", "Detailed"], questionAt: "2026-12-01T10:03:00.000Z",
    });
    expect(askText()).toBe("How tight should I cut the intro?");
    expect(askCount()).toBe("· 1 of 3");

    // Answering Question 1 advances to Question 2 (1 of 2).
    await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-ask-choice")!.click());
    await act(async () => {});
    expect(answerTask).toHaveBeenCalledWith("task_q1", "Keep the setup", undefined, undefined,
      { expectedQuestion: expect.objectContaining({ question: t1.question }) });
    expect(askText()).toBe("Which music mood fits?");
    expect(askCount()).toBe("· 1 of 2");

    // Answering Question 2 advances to Question 3 (no count left).
    await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-ask-choice")!.click());
    await act(async () => {});
    expect(answerTask).toHaveBeenCalledWith("task_q2", "Upbeat", undefined, undefined,
      { expectedQuestion: { question: "Which music mood fits?", questionAt: "2026-12-01T10:02:00.000Z" } });
    expect(askText()).toBe("Keep chapter cards short?");
    expect(askCount()).toBeUndefined();
  });

  it.each(["a choice", "a typed answer", "another window", "a reconnect with a follow-up"])("keeps concurrent questions in one thread separate across %s", async where => {
    const db = buildDb();
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: db.changes, tasks: db.tasks, notes: db.notes })
      .find(t => t.changes.some(c => c.id === change.id))!.id;
    // Two parallel revisions in the SAME thread: revA created earlier, revB created later.
    const revA = Task.parse({
      ...baseTask, id: "task_rev_a", instruction: "Tighten cut A", state: "running",
      context: { changeId: change.id, editIndex: 0, threadId: ownerThreadId },
      createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z",
    });
    const revB = Task.parse({
      ...baseTask, id: "task_rev_b", instruction: "Fix captions B", state: "waiting_for_user",
      question: "Make captions larger or bolder?", questionChoices: ["Larger", "Bolder"],
      context: { changeId: change.id, editIndex: 1, threadId: ownerThreadId },
      createdAt: "2026-12-01T10:00:05.000Z", startedAt: "2026-12-01T10:00:06.000Z",
    });
    const { answerTask, updateTask, askText, askCount } = await mountWorkspace(db, [...db.tasks.filter(t => t.state === "done"), revA, revB], {
      beforeRender: head => {
        vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
          version: head,
          edits: threadId === ownerThreadId ? [
            { changeId: change.id, spot: 0, label: "Cut A", range: { start: 0, end: 2 }, previous: [], check: "Check cut A." },
            { changeId: change.id, spot: 1, label: "Captions B", range: { start: 3, end: 6 }, previous: [], check: "Check captions." },
          ] : [],
        }));
      },
    });

    // revB asked first: composer shows revB's question.
    expect(askText()).toBe("Make captions larger or bolder?");
    expect(askCount()).toBeUndefined();

    // Earlier-created revA in the SAME thread now asks a question (even without questionAt).
    await updateTask("task_rev_a", { state: "waiting_for_user", question: "Cut after the breath?", questionChoices: ["Before", "After"] });
    // Composer stays pinned to revB ("1 of 2") and answers revB when clicked!
    expect(askText()).toBe("Make captions larger or bolder?");
    expect(askCount()).toBe("· 1 of 2");
    if (where === "another window" || where === "a reconnect with a follow-up") {
      const draft = "Use larger captions please";
      const createTask = vi.fn().mockResolvedValue(revB);
      useHostsStore.setState({ hosts: db.hosts });
      useProjectStore.setState({ createTask });
      await act(async () => useUiStore.getState().setAgentDraft(draft));
      const updated = where === "a reconnect with a follow-up"
        ? { question: "Which caption style should I use?", questionChoices: ["Modern", "Classic"] }
        : { state: "queued" as const, question: null, questionAt: undefined, questionChoices: undefined };
      await updateTask(revB.id, updated, false);
      expect(useUiStore.getState().agentDraft).toBe(draft);
      expect(askText()).toBeUndefined();
      await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-send")!.click());
      expect(answerTask).not.toHaveBeenCalled();
      expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({ instruction: draft }));
      return;
    }
    if (where === "a typed answer") {
      await act(async () => useUiStore.getState().setAgentDraft("Larger please"));
      await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-send")!.click());
      expect(answerTask).toHaveBeenCalledWith("task_rev_b", "Larger please", undefined, undefined,
      { expectedQuestion: expect.objectContaining({ question: revB.question }) });
      expect(useUiStore.getState().agentDraft).toBe("");
    } else {
      await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-ask-choice")!.click());
      expect(answerTask).toHaveBeenCalledWith("task_rev_b", "Larger", undefined, undefined,
      { expectedQuestion: expect.objectContaining({ question: revB.question }) });
    }

    // Next up in the queue: revA!
    expect(askText()).toBe("Cut after the breath?");
    expect(askCount()).toBeUndefined();
  });

  it("stays on an explicitly selected question when a third question arrives", async () => {
    const db = buildDb();
    const t1 = Task.parse({
      ...baseTask, id: "task_sel_1", instruction: "First request", state: "waiting_for_user",
      question: "Question one?", questionChoices: ["Yes 1", "No 1"],
      createdAt: "2026-12-01T10:00:00.000Z", questionAt: "2026-12-01T10:01:00.000Z",
    });
    const t2 = Task.parse({
      ...baseTask, id: "task_sel_2", instruction: "Second request", state: "waiting_for_user",
      question: "Question two?", questionChoices: ["Yes 2", "No 2"],
      createdAt: "2026-12-01T10:00:05.000Z", questionAt: "2026-12-01T10:02:00.000Z",
    });
    const t3 = Task.parse({
      ...baseTask, id: "task_sel_3", instruction: "Third request", state: "running",
      createdAt: "2026-12-01T10:00:10.000Z",
    });
    const { answerTask, updateTask, askText, askCount } = await mountWorkspace(db, [t3, t2, t1, ...db.tasks.filter(t => t.state === "done")]);

    expect(askText()).toBe("Question one?");
    expect(askCount()).toBe("· 1 of 2");

    // Editor explicitly clicks "Answer" on Question two in the chat.
    const answerBtn = env.container.querySelector<HTMLButtonElement>('[data-run="task_sel_2"] .unit-answer')!;
    expect(answerBtn).not.toBeNull();
    await act(async () => answerBtn.click());
    await act(async () => {});
    expect(askText()).toBe("Question two?");
    expect(askCount()).toBe("· 2 of 2");

    // Question three arrives: editor stays on Question two ("2 of 3"), and Question three joins the end.
    await updateTask("task_sel_3", {
      state: "waiting_for_user", question: "Question three?",
      questionChoices: ["Yes 3", "No 3"], questionAt: "2026-12-01T10:03:00.000Z",
    });
    expect(askText()).toBe("Question two?");
    expect(askCount()).toBe("· 2 of 3");

    // Answering Question two returns to the front of the queue (Question one, "1 of 2").
    await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-ask-choice")!.click());
    await act(async () => {});
    expect(answerTask).toHaveBeenCalledWith("task_sel_2", "Yes 2", undefined, undefined,
      { expectedQuestion: expect.objectContaining({ question: t2.question }) });
    expect(askText()).toBe("Question one?");
    expect(askCount()).toBe("· 1 of 2");
  });

  it("stays on the active question when an already-open edit's background revision asks a new question", async () => {
    const db = buildDb();
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: db.changes, tasks: db.tasks, notes: db.notes })
      .find(t => t.changes.some(c => c.id === change.id))!.id;
    const openEditRev = Task.parse({
      ...baseTask, id: "task_open_edit_rev", instruction: "Tighten cut", state: "running",
      context: { changeId: change.id, editIndex: 0, threadId: ownerThreadId },
      createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z",
    });
    const otherQuestion = Task.parse({
      ...baseTask, id: "task_other_q", instruction: "Add upbeat intro music", state: "waiting_for_user",
      question: "Upbeat or calm music?", questionChoices: ["Upbeat", "Calm"],
      createdAt: "2026-12-01T10:00:05.000Z", startedAt: "2026-12-01T10:00:06.000Z", questionAt: "2026-12-01T10:01:00.000Z",
    });
    const { answerTask, updateTask, askText, askCount } = await mountWorkspace(db, [...db.tasks.filter(t => t.state === "done"), openEditRev, otherQuestion], {
      beforeRender: head => {
        vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
          version: head,
          edits: threadId === ownerThreadId ? [
            { changeId: change.id, spot: 0, label: "Cut false start", range: { start: 0, end: 2 }, previous: [], check: "Check join." },
          ] : [],
        }));
      },
    });

    // Open the edit from Working, then click Answer on the waiting music question in chat.
    const workingToggle = [...env.container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
      .find(b => b.textContent?.startsWith("Working"))!;
    if (workingToggle.getAttribute("aria-expanded") !== "true") await act(async () => workingToggle.click());
    const workingRow = env.container.querySelector<HTMLButtonElement>('.review-sec-body[aria-label="Working"] button.simple-edit')!;
    await act(async () => workingRow.click());
    await act(async () => {});
    const answerBtn = env.container.querySelector<HTMLButtonElement>('[data-run="task_other_q"] .unit-answer');
    if (answerBtn) await act(async () => answerBtn.click());
    await act(async () => {});
    expect(askText()).toBe("Upbeat or calm music?");

    // Now the open edit's background revision asks a question: must NOT hijack the active music question!
    await updateTask("task_open_edit_rev", {
      state: "waiting_for_user", question: "Trim before the breath?",
      questionChoices: ["Before", "After"], questionAt: "2026-12-01T10:02:00.000Z",
    });
    expect(askText()).toBe("Upbeat or calm music?");
    expect(askCount()).toBe("· 1 of 2");

    // Once the music question is answered, the queued edit question comes up next.
    await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-ask-choice")!.click());
    await act(async () => {});
    expect(answerTask).toHaveBeenCalledWith("task_other_q", "Upbeat", undefined, undefined,
      { expectedQuestion: expect.objectContaining({ question: otherQuestion.question }) });
    expect(askText()).toBe("Trim before the breath?");
    expect(askCount()).toBeUndefined();
  });

  it.each(["an ordinary question", "a question about changed footage"])("answers %s on the open cut's card, with the words already written", async kind => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!, timeline = db.timelines[project.head!]!;
    const cut = { start: 2, end: 3, reason: "A clean retake." };
    const pass = { ...db.changes.find(c => c.id === "chg_ready")!, intent: "suggestion" as const, state: "revising" as const, taskId: "task_done",
      cutReasons: [cut], cutAssessments: [{ index: 0, verdict: "ask" as const, ...cut }] };
    const changes = db.changes.map(c => c.id === pass.id ? pass : c), done = db.tasks.filter(t => t.state === "done");
    const threadId = buildThreads({ changes, tasks: done, notes: db.notes }).find(t => t.changes.some(c => c.id === pass.id))!.id;
    // The editor sent the cut back, and Scarlet stopped to ask about it.
    const asked = Task.parse({
      id: "task_sent_back", projectId: PRJ, kind: "revise", agent: "claude", createdBy: { type: "human", name: "Editor" }, changeIds: [],
      instruction: "Keep the first take.", state: "waiting_for_user", question: "Cut after the breath, or before it?",
      context: { threadId, changeId: pass.id, cutIndex: 0, time: cut.start, end: cut.end, message: "Keep the first take." },
      createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z",
      ...(kind === "a question about changed footage" && { cutConflict: { version: project.head!, range: { start: 2, end: 3 } } }),
    });
    const answerTask = vi.fn().mockResolvedValue(undefined), revise = vi.fn().mockResolvedValue(undefined);
    const ops = [{ op: "rippleDelete" as const, start: cut.start, end: cut.end }];
    await mountWorkspace(db, [...done, asked], {
      changes, hosts: true, store: { answerTask, revise },
      beforeRender: head => {
        vi.spyOn(api, "cutReview").mockResolvedValue({ review: planCutReview(timeline, { ...applyOps(timeline, ops), version: pass.toVersion }, project.media, ops) });
        vi.spyOn(api, "threadEdits").mockResolvedValue({ version: head, edits: [] });
      },
    });
    const askText = () => env.container.querySelector(".composer-ask-text")?.textContent ?? "";
    const field = () => env.container.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
    const standing = () => env.container.querySelector('[aria-label="Call"] .edit-card-status.is-ask')!;

    // Opened from its row, the cut's card says the question, and the box is on it.
    await act(async () => env.container.querySelector<HTMLButtonElement>('[role="group"][aria-label="Needs review"] .is-asking')!.click());
    await act(async () => {});
    expect(env.container.querySelector('[aria-label="Call"] .edit-card-ask')?.textContent).toBe(`Scarlet asks ${asked.question}`);
    expect(askText()).toContain(asked.question);

    // Words written for something else come along when Needs your answer puts the box back on the question.
    await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-ask-clear")!.click());
    await act(async () => useUiStore.getState().setAgentDraft("Before it, please."));
    expect(askText()).toBe("");
    expect(standing().tagName).toBe("BUTTON");
    await act(async () => (standing() as HTMLButtonElement).click());
    await act(async () => {});
    expect([askText(), field().value]).toEqual([expect.stringContaining(asked.question!), "Before it, please."]);

    await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-send")!.click());
    expect(answerTask).toHaveBeenCalledExactlyOnceWith(asked.id, "Before it, please.", undefined, expect.objectContaining({ agent: "claude" }),
      { expectedQuestion: expect.objectContaining({ question: asked.question }) });
    expect(revise).not.toHaveBeenCalled();
  });

  it("answers a waiting question when a time range is attached and stays pinned when questionAt arrives", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const q1 = Task.parse({
      ...baseTask, id: "task_range_q", instruction: "Tighten the section", state: "waiting_for_user",
      question: "Which part should I tighten?", createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z",
    });
    const answerTask = vi.fn().mockResolvedValue(undefined);
    const createTask = vi.fn().mockResolvedValue(q1);
    const { updateTask } = await mountWorkspace(db, [q1, ...db.tasks.filter(t => t.state === "done")], {
      hosts: true, store: { answerTask, createTask }, stubEmptyThreadEdits: false,
    });
    // A later update fills in questionAt on the same waiting question; the pinned draft stays attached to it.
    await act(async () => useUiStore.getState().setAgentDraft("This part"));
    await updateTask(q1.id, { questionAt: "2026-12-01T10:01:00.000Z" });
    // Attach a marked range on the ruler while answering.
    await act(async () => useUiStore.getState().setAgentContext({ time: 42, end: 51, clipIds: [], version: project.head ?? undefined }));
    await act(async () => {});
    await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-send")!.click());
    await act(async () => {});
    expect(createTask).not.toHaveBeenCalled();
    expect(answerTask).toHaveBeenCalledWith(
      "task_range_q",
      expect.stringMatching(/^At 0:42.*0:51 — This part$/),
      undefined,
      expect.objectContaining({ agent: "claude" }),
      { expectedQuestion: { question: "Which part should I tighten?", questionAt: "2026-12-01T10:01:00.000Z" } },
    );
  });

  async function openNotesWithQuestion(draft?: string) {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const raw = project.media.find(m => m.kind === "video") ?? project.media[0]!;
    const waiting = Task.parse({
      ...baseTask, id: "task_bg_q", instruction: "Tighten intro", state: "waiting_for_user",
      question: "Keep the intro?", questionChoices: ["Yes", "No"],
      createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z", questionAt: "2026-12-01T10:01:00.000Z",
    });
    const answerTask = vi.fn().mockResolvedValue(undefined);
    const createTask = vi.fn().mockResolvedValue(waiting);
    await mountWorkspace(db, [waiting, ...db.tasks.filter(t => t.state === "done")], {
      hosts: true, store: { answerTask, createTask }, stubEmptyThreadEdits: false,
    });
    if (draft) await act(async () => useUiStore.getState().setAgentDraft(draft));
    const takeNotes = async () => {
      // Enter Notes mode for the raw clip by opening Media and clicking Take notes.
      const mediaBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("Media") || b.getAttribute("aria-label")?.includes("Media"))!;
      await act(async () => mediaBtn.click());
      await act(async () => { await vi.dynamicImportSettled(); });
      const takeNotesBtn = await vi.waitFor(() => {
        const b = env.container.querySelector<HTMLButtonElement>(`button[aria-label="Take notes on ${raw.name}"]`);
        if (!b) throw new Error("Take notes button not rendered yet");
        return b;
      });
      await act(async () => takeNotesBtn.click());
      await act(async () => {});
    };
    await takeNotes();
    return { raw, answerTask, createTask, db, takeNotes };
  }

  it("parks a waiting answer while a file has its own unsent note, even after reopening", async () => {
    const { raw, takeNotes, answerTask, createTask } = await openNotesWithQuestion("My answer");
    const field = () => env.container.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
    expect(field().value).toBe("");
    await act(async () => {
      useUiStore.getState().setAgentContext({ mediaId: raw.id, time: 12, clipIds: [] });
      useUiStore.getState().setAgentDraft("Private note");
    });
    await act(async () => env.container.querySelector<HTMLButtonElement>(".notes-mode-back")!.click());
    expect(field().value).toBe("My answer");
    expect(env.container.querySelector(".composer-ask")).not.toBeNull();
    await takeNotes();
    expect(field().value).toBe("Private note");
    expect(env.container.querySelector(".composer-aim-line")?.textContent).toContain("Note at 0:12");
    expect(answerTask).not.toHaveBeenCalled();
    expect(createTask).not.toHaveBeenCalled();
    await act(async () => env.container.querySelector<HTMLButtonElement>('button[aria-label="Send as an edit instead"]')!.click());
    await act(async () => env.container.querySelector<HTMLButtonElement>(".notes-mode-back")!.click());
    expect(field().value).toBe("My answer");
    await takeNotes();
    expect(field().value).toBe("Private note");
    expect(env.container.querySelector(".composer-send")?.getAttribute("aria-label")).toBe("Start new edit");
  });

  it("keeps a new draft and dictation safe when an earlier note needs the box to become an edit", async () => {
    const { raw, db, createTask } = await openNotesWithQuestion();
    const note = { ...db.notes[0]!, mediaId: raw.id, time: 3, text: "First note" };
    await act(async () => {
      useHostsStore.setState({ hosts: [] });
      useProjectStore.setState({ createNote: vi.fn().mockResolvedValue({ note }) });
      useUiStore.getState().setAgentDraft(note.text);
    });
    await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-send")!.click());
    const action = () => env.container.querySelector<HTMLButtonElement>(".note-saved-notice button")!;
    expect(action().textContent).toBe("Edit now instead");
    await act(async () => useUiStore.getState().setAgentDraft("My second note"));
    await act(async () => action().click());
    expect(useUiStore.getState().agentDraft).toBe("My second note");
    expect(env.container.querySelector(".composer-input textarea")?.getAttribute("placeholder")).toBe("Add a note…");
    await act(async () => useUiStore.setState({ agentDraft: "", speaking: true }));
    expect(action().disabled).toBe(true);
    await act(async () => useUiStore.getState().setSpeaking(false));
    await act(async () => action().click());
    expect(useUiStore.getState().agentDraft).toBe(note.text);
    expect(useUiStore.getState().agentContext).toMatchObject({ mediaId: raw.id, time: note.time });
    expect(createTask).not.toHaveBeenCalled();
  });

  it("hides stale Answer tags in Notes mode when switching a note to a new edit", async () => {
    const { answerTask, createTask } = await openNotesWithQuestion();
    // Switch the note tag off ("Send as an edit instead") via its × button.
    const editInstead = env.container.querySelector<HTMLButtonElement>('button[aria-label="Send as an edit instead"]')!;
    expect(editInstead).toBeTruthy();
    await act(async () => editInstead.click());
    await act(async () => {});
    expect(env.container.querySelector(".composer-ask")).toBeNull();
    expect(env.container.querySelector(".composer-aim")?.textContent ?? "").not.toMatch(/Answer|Reply/);
    await act(async () => useUiStore.getState().setAgentDraft("Trim the opening of this take"));
    await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-send")!.click());
    await act(async () => {});
    expect(answerTask).not.toHaveBeenCalled();
    expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({ instruction: "Trim the opening of this take" }));
  });
});
