// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADD_MESSAGE, fullRenderContext, REJECT_MESSAGE, Task } from "@scarlet/shared";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { buildThreads } from "../../lib/threads";
import { api } from "../../lib/client";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { SimpleWorkspace } from "../SimpleWorkspace";

function stubMedia() {
  Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: vi.fn(() => Promise.resolve()) });
  Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() });
}

describe("the × on a queued request", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const oldUi = useUiStore.getState();
  const oldProject = useProjectStore.getState();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMedia();
    localStorage.clear();
    useUiStore.setState({ ...oldUi, newLayout: true }, true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    useProjectStore.setState(oldProject, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps Add and Reject edit out of chat queue in the three-column layout (removing them from Working without touching the draft) and still hands back a typed request", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const change = {
      ...baseApproved, id: "chg_queue_remove", state: "approved" as const, taskId: "task_queue_remove", appliedVersion: project.head!,
      appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [], createdAt: "2026-11-24T10:00:00.000Z",
      description: "Added titles and a spot for B-roll.", ops: [],
    };
    const madeIt = Task.parse({
      id: "task_queue_remove", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Add titles", state: "done",
      createdBy: { type: "human", name: "Editor" }, changeIds: [change.id], createdAt: "2026-11-24T10:00:00.000Z",
    });
    const threadId = buildThreads({ changes: [change], tasks: [madeIt], notes: [] })[0]!.id;
    const waiting = (id: string, minute: number, instruction: string, context: Record<string, unknown>) => Task.parse({
      id, projectId: PRJ, kind: "edit", agent: "claude", instruction, state: "queued", createdBy: { type: "human", name: "Editor" },
      changeIds: [], createdAt: `2026-11-24T10:0${minute}:00.000Z`, context,
    });
    const add = waiting("task_add", 1, "Make or find what this to-do says to add, and put it in the video there.", { threadId, changeId: change.id, editIndex: 0, message: ADD_MESSAGE });
    const reject = waiting("task_reject", 2, "Take this edit out of the video and leave the rest as it is.", { threadId, changeId: change.id, editIndex: 1, message: REJECT_MESSAGE });
    const typed = waiting("task_typed", 3, "Lower the music.", { message: "Lower the music." });
    const data: ProjectData = {
      id: PRJ, project: { ...project, editingPaused: true }, timeline: db.timelines[project.head!]!, media: project.media, changes: [change], notes: [], renders: db.renders,
      tasks: [madeIt, add, reject, typed], taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const cancelTask = vi.fn().mockResolvedValue(undefined);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), cancelTask });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, id) => ({
      version: project.head!,
      edits: id === threadId ? [
        { changeId: change.id, spot: 0, label: "B-roll of the launch", range: { start: 5, end: 8 }, previous: [], marker: true, check: "Add footage of the launch." },
        { changeId: change.id, spot: 1, label: "Opening title", range: { start: 12, end: 15 }, kind: "graphic", previous: [] },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const queueRow = (words: string) => [...container.querySelectorAll<HTMLElement>('[aria-label="Queued requests"] .queue-row')]
      .find(r => r.querySelector(".queue-text")?.textContent === words);
    const draft = () => useUiStore.getState().agentDraft;
    // Card button actions stay out of the chat queue in the 3-column desktop view; typed requests stay in chat.
    expect([!!queueRow(ADD_MESSAGE), !!queueRow(REJECT_MESSAGE), !!queueRow("Lower the music.")]).toEqual([false, false, true]);
    expect(draft()).toBe("");

    // Working auto-opens for the card actions and lets the editor remove each without touching the draft.
    const workingRows = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Working"] ol > li')];
    expect(workingRows.map(li => li.querySelector(".simple-edit-words")?.textContent)).toEqual(["B-roll of the launch", "Opening title"]);
    await act(async () => workingRows[0]!.querySelector<HTMLButtonElement>(".simple-stop")!.click());
    await act(async () => {});
    expect(cancelTask).toHaveBeenLastCalledWith("task_add", true);
    expect(draft()).toBe("");
    await act(async () => workingRows[1]!.querySelector<HTMLButtonElement>(".simple-stop")!.click());
    await act(async () => {});
    expect(cancelTask).toHaveBeenLastCalledWith("task_reject", true);
    expect(draft()).toBe("");

    // A request the editor typed keeps its pencil in chat, and its words land in the empty box on remove.
    expect(queueRow("Lower the music.")!.querySelector(".queue-reword")).not.toBeNull();
    await act(async () => queueRow("Lower the music.")!.querySelector<HTMLButtonElement>(".queue-remove")!.click());
    await act(async () => {});
    expect(cancelTask).toHaveBeenLastCalledWith("task_typed", true);
    expect(draft()).toBe("Lower the music.");
  });

  it("only removes an Add or a Reject edit in the classic queue tray without touching the draft, and still hands back a typed request", async () => {
    useUiStore.setState({ ...oldUi, newLayout: false }, true);
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const change = {
      ...baseApproved, id: "chg_queue_remove", state: "approved" as const, taskId: "task_queue_remove", appliedVersion: project.head!,
      appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [], createdAt: "2026-11-24T10:00:00.000Z",
      description: "Added titles and a spot for B-roll.", ops: [],
    };
    const madeIt = Task.parse({
      id: "task_queue_remove", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Add titles", state: "done",
      createdBy: { type: "human", name: "Editor" }, changeIds: [change.id], createdAt: "2026-11-24T10:00:00.000Z",
    });
    const threadId = buildThreads({ changes: [change], tasks: [madeIt], notes: [] })[0]!.id;
    const waiting = (id: string, minute: number, instruction: string, context: Record<string, unknown>) => Task.parse({
      id, projectId: PRJ, kind: "edit", agent: "claude", instruction, state: "queued", createdBy: { type: "human", name: "Editor" },
      changeIds: [], createdAt: `2026-11-24T10:0${minute}:00.000Z`, context,
    });
    const add = waiting("task_add", 1, "Make or find what this to-do says to add, and put it in the video there.", { threadId, changeId: change.id, editIndex: 0, message: ADD_MESSAGE });
    const reject = waiting("task_reject", 2, "Take this edit out of the video and leave the rest as it is.", { threadId, changeId: change.id, editIndex: 1, message: REJECT_MESSAGE });
    const typed = waiting("task_typed", 3, "Lower the music.", { message: "Lower the music." });
    const data: ProjectData = {
      id: PRJ, project: { ...project, editingPaused: true }, timeline: db.timelines[project.head!]!, media: project.media, changes: [change], notes: [], renders: db.renders,
      tasks: [madeIt, add, reject, typed], taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const cancelTask = vi.fn().mockResolvedValue(undefined);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), cancelTask });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, id) => ({
      version: project.head!,
      edits: id === threadId ? [
        { changeId: change.id, spot: 0, label: "B-roll of the launch", range: { start: 5, end: 8 }, previous: [], marker: true, check: "Add footage of the launch." },
        { changeId: change.id, spot: 1, label: "Opening title", range: { start: 12, end: 15 }, kind: "graphic", previous: [] },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    // Open the classic queue tray to inspect every queued item.
    await act(async () => container.querySelector<HTMLButtonElement>("button.queue-head")!.click());
    await act(async () => {});

    const row = (words: string) => [...container.querySelectorAll<HTMLElement>(".queue-row")]
      .find(r => r.querySelector(".queue-text")?.textContent === words)!;
    const remove = async (words: string) => {
      await act(async () => row(words).querySelector<HTMLButtonElement>(".queue-remove")!.click());
      await act(async () => {});
    };
    const draft = () => useUiStore.getState().agentDraft;
    expect([!!row(ADD_MESSAGE), !!row(REJECT_MESSAGE), !!row("Lower the music.")]).toEqual([true, true, true]);
    expect(draft()).toBe("");
    await remove(ADD_MESSAGE);
    expect(cancelTask).toHaveBeenLastCalledWith("task_add", true);
    expect(draft()).toBe("");
    await remove(REJECT_MESSAGE);
    expect(cancelTask).toHaveBeenLastCalledWith("task_reject", true);
    expect(draft()).toBe("");
    expect([row(ADD_MESSAGE).querySelector(".queue-reword"), row(REJECT_MESSAGE).querySelector(".queue-reword")]).toEqual([null, null]);
    expect(row("Lower the music.").querySelector(".queue-reword")).not.toBeNull();
    await remove("Lower the music.");
    expect(cancelTask).toHaveBeenLastCalledWith("task_typed", true);
    expect(draft()).toBe("Lower the music.");
  });
});
