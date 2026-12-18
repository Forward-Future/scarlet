// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fullRenderContext, Task } from "@scarlet/shared";
import { applyOps, planCutReview } from "@scarlet/timeline";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { buildThreads } from "../../lib/threads";
import { api } from "../../lib/client";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useHostsStore } from "../../stores/hosts";
import { useUiStore } from "../../stores/ui";
import { SimpleWorkspace } from "../SimpleWorkspace";

function stubMedia() {
  Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: vi.fn(() => Promise.resolve()) });
  Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() });
}

describe("Workspace incoming question queue", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const oldUi = useUiStore.getState();
  const oldHosts = useHostsStore.getState();
  const oldProject = useProjectStore.getState();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMedia();
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    useHostsStore.setState(oldHosts, true);
    useUiStore.setState(oldUi, true);
    useProjectStore.setState(oldProject, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function stubWorkspaceApi(db: ReturnType<typeof buildDb>) {
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
  }

  it("keeps the active question in place when new questions arrive and adds them to the end of the queue", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const base = { projectId: PRJ, kind: "edit" as const, agent: "claude" as const, createdBy: { type: "human" as const, name: "Editor" }, changeIds: [] };
    const t1 = Task.parse({
      ...base, id: "task_q1", instruction: "Tighten the intro", state: "waiting_for_user",
      question: "How tight should I cut the intro?", questionChoices: ["Keep the setup", "Jump straight in"],
      createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z", questionAt: "2026-12-01T10:01:00.000Z",
    });
    const t2 = Task.parse({
      ...base, id: "task_q2", instruction: "Add background music", state: "running",
      createdAt: "2026-12-01T10:00:10.000Z", startedAt: "2026-12-01T10:00:11.000Z",
    });
    const t3 = Task.parse({
      ...base, id: "task_q3", instruction: "Add chapter titles", state: "running",
      createdAt: "2026-12-01T10:00:20.000Z", startedAt: "2026-12-01T10:00:21.000Z",
    });
    // Tasks ordered created_at DESC (as GET /projects/:id/tasks returns): newer t3, t2 precede t1.
    let data: ProjectData = {
      id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
      tasks: [t3, t2, t1, ...db.tasks.filter(t => t.state === "done")],
      taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const answerTask = vi.fn().mockImplementation(async (taskId: string) => {
      data = { ...data, tasks: data.tasks.map(t => t.id === taskId ? { ...t, state: "queued" as const, question: null, questionAt: undefined, questionChoices: undefined } : t) };
      useProjectStore.setState({ current: data });
    });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), answerTask });
    stubWorkspaceApi(db);
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    const askText = () => container.querySelector(".composer-ask-text")?.textContent;
    const askCount = () => container.querySelector(".composer-ask-count")?.textContent?.trim();

    expect(askText()).toBe("How tight should I cut the intro?");
    expect(askCount()).toBeUndefined();

    // Question 2 arrives from a newer task sitting earlier in `tasks` (and while the input is still empty).
    data = {
      ...data,
      tasks: data.tasks.map(t => t.id === "task_q2" ? {
        ...t, state: "waiting_for_user" as const, question: "Which music mood fits?",
        questionChoices: ["Upbeat", "Calm"], questionAt: "2026-12-01T10:02:00.000Z",
      } : t),
    };
    await act(async () => useProjectStore.setState({ current: data }));
    await act(async () => {});
    // Stays on Question 1; Question 2 is queued behind it.
    expect(askText()).toBe("How tight should I cut the intro?");
    expect(askCount()).toBe("· 1 of 2");

    // Question 3 arrives too: still stays on Question 1, now 1 of 3.
    data = {
      ...data,
      tasks: data.tasks.map(t => t.id === "task_q3" ? {
        ...t, state: "waiting_for_user" as const, question: "Keep chapter cards short?",
        questionChoices: ["Short", "Detailed"], questionAt: "2026-12-01T10:03:00.000Z",
      } : t),
    };
    await act(async () => useProjectStore.setState({ current: data }));
    await act(async () => {});
    expect(askText()).toBe("How tight should I cut the intro?");
    expect(askCount()).toBe("· 1 of 3");

    // Answering Question 1 advances to Question 2 (1 of 2).
    await act(async () => container.querySelector<HTMLButtonElement>(".composer-ask-choice")!.click());
    await act(async () => {});
    expect(answerTask).toHaveBeenCalledWith("task_q1", "Keep the setup", undefined, undefined,
      { expectedQuestion: expect.objectContaining({ question: t1.question }) });
    expect(askText()).toBe("Which music mood fits?");
    expect(askCount()).toBe("· 1 of 2");

    // Answering Question 2 advances to Question 3 (no count left).
    await act(async () => container.querySelector<HTMLButtonElement>(".composer-ask-choice")!.click());
    await act(async () => {});
    expect(answerTask).toHaveBeenCalledWith("task_q2", "Upbeat", undefined, undefined,
      { expectedQuestion: { question: "Which music mood fits?", questionAt: "2026-12-01T10:02:00.000Z" } });
    expect(askText()).toBe("Keep chapter cards short?");
    expect(askCount()).toBeUndefined();
  });

  it.each(["a choice", "a typed answer", "another window", "a reconnect with a follow-up"])("keeps concurrent questions in one thread separate across %s", async where => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: db.changes, tasks: db.tasks, notes: db.notes })
      .find(t => t.changes.some(c => c.id === change.id))!.id;
    const base = { projectId: PRJ, kind: "edit" as const, agent: "claude" as const, createdBy: { type: "human" as const, name: "Editor" }, changeIds: [] };
    // Two parallel revisions in the SAME thread: revA created earlier, revB created later.
    const revA = Task.parse({
      ...base, id: "task_rev_a", instruction: "Tighten cut A", state: "running",
      context: { changeId: change.id, editIndex: 0, threadId: ownerThreadId },
      createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z",
    });
    const revB = Task.parse({
      ...base, id: "task_rev_b", instruction: "Fix captions B", state: "waiting_for_user",
      question: "Make captions larger or bolder?", questionChoices: ["Larger", "Bolder"],
      context: { changeId: change.id, editIndex: 1, threadId: ownerThreadId },
      createdAt: "2026-12-01T10:00:05.000Z", startedAt: "2026-12-01T10:00:06.000Z",
    });
    let data: ProjectData = {
      id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
      tasks: [...db.tasks.filter(t => t.state === "done"), revA, revB],
      taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const answerTask = vi.fn().mockImplementation(async (taskId: string) => {
      data = { ...data, tasks: data.tasks.map(t => t.id === taskId ? { ...t, state: "queued" as const, question: null, questionAt: undefined, questionChoices: undefined } : t) };
      useProjectStore.setState({ current: data });
    });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), answerTask });
    stubWorkspaceApi(db);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === ownerThreadId ? [
        { changeId: change.id, spot: 0, label: "Cut A", range: { start: 0, end: 2 }, previous: [], check: "Check cut A." },
        { changeId: change.id, spot: 1, label: "Captions B", range: { start: 3, end: 6 }, previous: [], check: "Check captions." },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    const askText = () => container.querySelector(".composer-ask-text")?.textContent;
    const askCount = () => container.querySelector(".composer-ask-count")?.textContent?.trim();

    // revB asked first: composer shows revB's question.
    expect(askText()).toBe("Make captions larger or bolder?");
    expect(askCount()).toBeUndefined();

    // Earlier-created revA in the SAME thread now asks a question (even without questionAt).
    data = {
      ...data,
      tasks: data.tasks.map(t => t.id === "task_rev_a" ? {
        ...t, state: "waiting_for_user" as const, question: "Cut after the breath?",
        questionChoices: ["Before", "After"],
      } : t),
    };
    await act(async () => useProjectStore.setState({ current: data }));
    await act(async () => {});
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
        ? { ...revB, question: "Which caption style should I use?", questionChoices: ["Modern", "Classic"] }
        : { ...revB, state: "queued" as const, question: null, questionAt: undefined, questionChoices: undefined };
      data = { ...data, tasks: data.tasks.map(t => t.id === revB.id ? updated : t) };
      await act(async () => useProjectStore.setState({ current: data }));
      expect(useUiStore.getState().agentDraft).toBe(draft);
      expect(askText()).toBeUndefined();
      await act(async () => container.querySelector<HTMLButtonElement>(".composer-send")!.click());
      expect(answerTask).not.toHaveBeenCalled();
      expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({ instruction: draft }));
      return;
    }
    if (where === "a typed answer") {
      await act(async () => useUiStore.getState().setAgentDraft("Larger please"));
      await act(async () => container.querySelector<HTMLButtonElement>(".composer-send")!.click());
      expect(answerTask).toHaveBeenCalledWith("task_rev_b", "Larger please", undefined, undefined,
      { expectedQuestion: expect.objectContaining({ question: revB.question }) });
      expect(useUiStore.getState().agentDraft).toBe("");
    } else {
      await act(async () => container.querySelector<HTMLButtonElement>(".composer-ask-choice")!.click());
      expect(answerTask).toHaveBeenCalledWith("task_rev_b", "Larger", undefined, undefined,
      { expectedQuestion: expect.objectContaining({ question: revB.question }) });
    }

    // Next up in the queue: revA!
    expect(askText()).toBe("Cut after the breath?");
    expect(askCount()).toBeUndefined();
  });

  it("stays on an explicitly selected question when a third question arrives", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const base = { projectId: PRJ, kind: "edit" as const, agent: "claude" as const, createdBy: { type: "human" as const, name: "Editor" }, changeIds: [] };
    const t1 = Task.parse({
      ...base, id: "task_sel_1", instruction: "First request", state: "waiting_for_user",
      question: "Question one?", questionChoices: ["Yes 1", "No 1"],
      createdAt: "2026-12-01T10:00:00.000Z", questionAt: "2026-12-01T10:01:00.000Z",
    });
    const t2 = Task.parse({
      ...base, id: "task_sel_2", instruction: "Second request", state: "waiting_for_user",
      question: "Question two?", questionChoices: ["Yes 2", "No 2"],
      createdAt: "2026-12-01T10:00:05.000Z", questionAt: "2026-12-01T10:02:00.000Z",
    });
    const t3 = Task.parse({
      ...base, id: "task_sel_3", instruction: "Third request", state: "running",
      createdAt: "2026-12-01T10:00:10.000Z",
    });
    let data: ProjectData = {
      id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
      tasks: [t3, t2, t1, ...db.tasks.filter(t => t.state === "done")],
      taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const answerTask = vi.fn().mockImplementation(async (taskId: string) => {
      data = { ...data, tasks: data.tasks.map(t => t.id === taskId ? { ...t, state: "queued" as const, question: null, questionAt: undefined, questionChoices: undefined } : t) };
      useProjectStore.setState({ current: data });
    });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), answerTask });
    stubWorkspaceApi(db);
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    const askText = () => container.querySelector(".composer-ask-text")?.textContent;
    const askCount = () => container.querySelector(".composer-ask-count")?.textContent?.trim();

    expect(askText()).toBe("Question one?");
    expect(askCount()).toBe("· 1 of 2");

    // Editor explicitly clicks "Answer" on Question two in the chat.
    const answerBtn = container.querySelector<HTMLButtonElement>('[data-run="task_sel_2"] .unit-answer')!;
    expect(answerBtn).not.toBeNull();
    await act(async () => answerBtn.click());
    await act(async () => {});
    expect(askText()).toBe("Question two?");
    expect(askCount()).toBe("· 2 of 2");

    // Question three arrives: editor stays on Question two ("2 of 3"), and Question three joins the end.
    data = {
      ...data,
      tasks: data.tasks.map(t => t.id === "task_sel_3" ? {
        ...t, state: "waiting_for_user" as const, question: "Question three?",
        questionChoices: ["Yes 3", "No 3"], questionAt: "2026-12-01T10:03:00.000Z",
      } : t),
    };
    await act(async () => useProjectStore.setState({ current: data }));
    await act(async () => {});
    expect(askText()).toBe("Question two?");
    expect(askCount()).toBe("· 2 of 3");

    // Answering Question two returns to the front of the queue (Question one, "1 of 2").
    await act(async () => container.querySelector<HTMLButtonElement>(".composer-ask-choice")!.click());
    await act(async () => {});
    expect(answerTask).toHaveBeenCalledWith("task_sel_2", "Yes 2", undefined, undefined,
      { expectedQuestion: expect.objectContaining({ question: t2.question }) });
    expect(askText()).toBe("Question one?");
    expect(askCount()).toBe("· 1 of 2");
  });

  it("stays on the active question when an already-open edit's background revision asks a new question", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: db.changes, tasks: db.tasks, notes: db.notes })
      .find(t => t.changes.some(c => c.id === change.id))!.id;
    const base = { projectId: PRJ, kind: "edit" as const, agent: "claude" as const, createdBy: { type: "human" as const, name: "Editor" }, changeIds: [] };
    const openEditRev = Task.parse({
      ...base, id: "task_open_edit_rev", instruction: "Tighten cut", state: "running",
      context: { changeId: change.id, editIndex: 0, threadId: ownerThreadId },
      createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z",
    });
    const otherQuestion = Task.parse({
      ...base, id: "task_other_q", instruction: "Add upbeat intro music", state: "waiting_for_user",
      question: "Upbeat or calm music?", questionChoices: ["Upbeat", "Calm"],
      createdAt: "2026-12-01T10:00:05.000Z", startedAt: "2026-12-01T10:00:06.000Z", questionAt: "2026-12-01T10:01:00.000Z",
    });
    let data: ProjectData = {
      id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
      tasks: [...db.tasks.filter(t => t.state === "done"), openEditRev, otherQuestion],
      taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const answerTask = vi.fn().mockImplementation(async (taskId: string) => {
      data = { ...data, tasks: data.tasks.map(t => t.id === taskId ? { ...t, state: "queued" as const, question: null, questionAt: undefined, questionChoices: undefined } : t) };
      useProjectStore.setState({ current: data });
    });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), answerTask });
    stubWorkspaceApi(db);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === ownerThreadId ? [
        { changeId: change.id, spot: 0, label: "Cut false start", range: { start: 0, end: 2 }, previous: [], check: "Check join." },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    const askText = () => container.querySelector(".composer-ask-text")?.textContent;
    const askCount = () => container.querySelector(".composer-ask-count")?.textContent?.trim();

    // Open the edit from Working, then click Answer on the waiting music question in chat.
    const workingToggle = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
      .find(b => b.textContent?.startsWith("Working"))!;
    if (workingToggle.getAttribute("aria-expanded") !== "true") await act(async () => workingToggle.click());
    const workingRow = container.querySelector<HTMLButtonElement>('.review-sec-body[aria-label="Working"] button.simple-edit')!;
    await act(async () => workingRow.click());
    await act(async () => {});
    const answerBtn = container.querySelector<HTMLButtonElement>('[data-run="task_other_q"] .unit-answer');
    if (answerBtn) await act(async () => answerBtn.click());
    await act(async () => {});
    expect(askText()).toBe("Upbeat or calm music?");

    // Now the open edit's background revision asks a question: must NOT hijack the active music question!
    data = {
      ...data,
      tasks: data.tasks.map(t => t.id === "task_open_edit_rev" ? {
        ...t, state: "waiting_for_user" as const, question: "Trim before the breath?",
        questionChoices: ["Before", "After"], questionAt: "2026-12-01T10:02:00.000Z",
      } : t),
    };
    await act(async () => useProjectStore.setState({ current: data }));
    await act(async () => {});
    expect(askText()).toBe("Upbeat or calm music?");
    expect(askCount()).toBe("· 1 of 2");

    // Once the music question is answered, the queued edit question comes up next.
    await act(async () => container.querySelector<HTMLButtonElement>(".composer-ask-choice")!.click());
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
    const data: ProjectData = {
      id: PRJ, project, timeline, media: project.media, changes, notes: db.notes, renders: db.renders, tasks: [...done, asked],
      taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const answerTask = vi.fn().mockResolvedValue(undefined), revise = vi.fn().mockResolvedValue(undefined);
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), answerTask, revise });
    stubWorkspaceApi(db);
    const ops = [{ op: "rippleDelete" as const, start: cut.start, end: cut.end }];
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: planCutReview(timeline, { ...applyOps(timeline, ops), version: pass.toVersion }, project.media, ops) });
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    const askText = () => container.querySelector(".composer-ask-text")?.textContent ?? "";
    const field = () => container.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
    const standing = () => container.querySelector('[aria-label="Call"] .edit-card-status.is-ask')!;

    // Opened from its row, the cut's card says the question, and the box is on it.
    await act(async () => container.querySelector<HTMLButtonElement>('[role="group"][aria-label="Needs review"] .is-asking')!.click());
    await act(async () => {});
    expect(container.querySelector('[aria-label="Call"] .edit-card-ask')?.textContent).toBe(`Scarlet asks ${asked.question}`);
    expect(askText()).toContain(asked.question);

    // Words written for something else come along when Needs your answer puts the box back on the question.
    await act(async () => container.querySelector<HTMLButtonElement>(".composer-ask-clear")!.click());
    await act(async () => useUiStore.getState().setAgentDraft("Before it, please."));
    expect(askText()).toBe("");
    expect(standing().tagName).toBe("BUTTON");
    await act(async () => (standing() as HTMLButtonElement).click());
    await act(async () => {});
    expect([askText(), field().value]).toEqual([expect.stringContaining(asked.question!), "Before it, please."]);

    await act(async () => container.querySelector<HTMLButtonElement>(".composer-send")!.click());
    expect(answerTask).toHaveBeenCalledExactlyOnceWith(asked.id, "Before it, please.", undefined, expect.objectContaining({ agent: "claude" }),
      { expectedQuestion: expect.objectContaining({ question: asked.question }) });
    expect(revise).not.toHaveBeenCalled();
  });

  it("answers a waiting question when a time range is attached and stays pinned when questionAt arrives", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const base = { projectId: PRJ, kind: "edit" as const, agent: "claude" as const, createdBy: { type: "human" as const, name: "Editor" }, changeIds: [] };
    const q1 = Task.parse({
      ...base, id: "task_range_q", instruction: "Tighten the section", state: "waiting_for_user",
      question: "Which part should I tighten?", createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z",
    });
    let data: ProjectData = {
      id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
      tasks: [q1, ...db.tasks.filter(t => t.state === "done")],
      taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const answerTask = vi.fn().mockResolvedValue(undefined);
    const createTask = vi.fn().mockResolvedValue(q1);
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), answerTask, createTask });
    stubWorkspaceApi(db);

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    // A later update fills in questionAt on the same waiting question; the pinned draft stays attached to it.
    await act(async () => useUiStore.getState().setAgentDraft("This part"));
    const stamped = { ...q1, questionAt: "2026-12-01T10:01:00.000Z" };
    data = { ...data, tasks: data.tasks.map(t => t.id === q1.id ? stamped : t) };
    await act(async () => useProjectStore.setState({ current: data }));
    await act(async () => {});
    // Attach a marked range on the ruler while answering.
    await act(async () => useUiStore.getState().setAgentContext({ time: 42, end: 51, clipIds: [], version: project.head ?? undefined }));
    await act(async () => {});
    await act(async () => container.querySelector<HTMLButtonElement>(".composer-send")!.click());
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
    const base = { projectId: PRJ, kind: "edit" as const, agent: "claude" as const, createdBy: { type: "human" as const, name: "Editor" }, changeIds: [] };
    const waiting = Task.parse({
      ...base, id: "task_bg_q", instruction: "Tighten intro", state: "waiting_for_user",
      question: "Keep the intro?", questionChoices: ["Yes", "No"],
      createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z", questionAt: "2026-12-01T10:01:00.000Z",
    });
    const data: ProjectData = {
      id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
      tasks: [waiting, ...db.tasks.filter(t => t.state === "done")],
      taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const answerTask = vi.fn().mockResolvedValue(undefined);
    const createTask = vi.fn().mockResolvedValue(waiting);
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), answerTask, createTask });
    stubWorkspaceApi(db);

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    if (draft) await act(async () => useUiStore.getState().setAgentDraft(draft));
    const takeNotes = async () => {
      // Enter Notes mode for the raw clip by opening Media and clicking Take notes.
      const mediaBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("Media") || b.getAttribute("aria-label")?.includes("Media"))!;
      await act(async () => mediaBtn.click());
      await act(async () => { await vi.dynamicImportSettled(); });
      const takeNotesBtn = await vi.waitFor(() => {
        const b = container.querySelector<HTMLButtonElement>(`button[aria-label="Take notes on ${raw.name}"]`);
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
    const field = () => container.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
    expect(field().value).toBe("");
    await act(async () => {
      useUiStore.getState().setAgentContext({ mediaId: raw.id, time: 12, clipIds: [] });
      useUiStore.getState().setAgentDraft("Private note");
    });
    await act(async () => container.querySelector<HTMLButtonElement>(".notes-mode-back")!.click());
    expect(field().value).toBe("My answer");
    expect(container.querySelector(".composer-ask")).not.toBeNull();
    await takeNotes();
    expect(field().value).toBe("Private note");
    expect(container.querySelector(".composer-aim-line")?.textContent).toContain("Note at 0:12");
    expect(answerTask).not.toHaveBeenCalled();
    expect(createTask).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Send as an edit instead"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>(".notes-mode-back")!.click());
    expect(field().value).toBe("My answer");
    await takeNotes();
    expect(field().value).toBe("Private note");
    expect(container.querySelector(".composer-send")?.getAttribute("aria-label")).toBe("Start new edit");
  });

  it("keeps a new draft and dictation safe when an earlier note needs the box to become an edit", async () => {
    const { raw, db, createTask } = await openNotesWithQuestion();
    const note = { ...db.notes[0]!, mediaId: raw.id, time: 3, text: "First note" };
    await act(async () => {
      useHostsStore.setState({ hosts: [] });
      useProjectStore.setState({ createNote: vi.fn().mockResolvedValue({ note }) });
      useUiStore.getState().setAgentDraft(note.text);
    });
    await act(async () => container.querySelector<HTMLButtonElement>(".composer-send")!.click());
    const action = () => container.querySelector<HTMLButtonElement>(".note-saved-notice button")!;
    expect(action().textContent).toBe("Edit now instead");
    await act(async () => useUiStore.getState().setAgentDraft("My second note"));
    await act(async () => action().click());
    expect(useUiStore.getState().agentDraft).toBe("My second note");
    expect(container.querySelector(".composer-input textarea")?.getAttribute("placeholder")).toBe("Add a note…");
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
    const editInstead = container.querySelector<HTMLButtonElement>('button[aria-label="Send as an edit instead"]')!;
    expect(editInstead).toBeTruthy();
    await act(async () => editInstead.click());
    await act(async () => {});
    expect(container.querySelector(".composer-ask")).toBeNull();
    expect(container.querySelector(".composer-aim")?.textContent ?? "").not.toMatch(/Answer|Reply/);
    await act(async () => useUiStore.getState().setAgentDraft("Trim the opening of this take"));
    await act(async () => container.querySelector<HTMLButtonElement>(".composer-send")!.click());
    await act(async () => {});
    expect(answerTask).not.toHaveBeenCalled();
    expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({ instruction: "Trim the opening of this take" }));
  });
});
