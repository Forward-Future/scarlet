// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fullRenderContext, Task } from "@scarlet/shared";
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

describe("a revision sent from one edit of a grouped batch", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const oldUi = useUiStore.getState();
  const oldProject = useProjectStore.getState();
  const oldHosts = useHostsStore.getState();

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
    useHostsStore.setState(oldHosts, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("goes on to the next edit of that batch, not back to the batch's first edit", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const baseTimeline = structuredClone(db.timelines[project.head!]!);
    const leadClip = baseTimeline.tracks[0]!.clips[0]!;
    if (leadClip.kind === "media") leadClip.sourceOut = leadClip.sourceIn + 180;
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const batchChange = {
      ...baseApproved, id: "chg_batch_revise", state: "approved" as const, taskId: "task_batch_revise", appliedVersion: project.head!,
      appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [], createdAt: "2026-11-24T10:00:00.000Z",
      description: "Added model titles.", ops: [],
    };
    const batchTask = Task.parse({
      id: "task_batch_revise", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Add titles for every model", state: "done", createdBy: { type: "human", name: "Editor" },
      changeIds: [batchChange.id], createdAt: "2026-11-24T10:00:00.000Z",
    });
    const batchThread = buildThreads({ changes: [batchChange], tasks: [batchTask], notes: [] })[0]!;
    const data: ProjectData = {
      id: PRJ, project, timeline: baseTimeline, media: project.media, changes: [batchChange], notes: [], renders: db.renders,
      tasks: [batchTask], taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    vi.spyOn(window, "matchMedia").mockImplementation(query => ({
      matches: false, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList));
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "summarizeBatches").mockResolvedValue({ summaries: {}, pending: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === batchThread.id ? [
        { changeId: batchChange.id, spot: 0, label: "Haiku title", range: { start: 25, end: 28 }, kind: "graphic", previous: [] },
        { changeId: batchChange.id, spot: 1, label: "Sonnet title", range: { start: 60, end: 63 }, kind: "graphic", previous: [] },
        { changeId: batchChange.id, spot: 2, label: "Hydrogen title", range: { start: 100, end: 103 }, kind: "graphic", previous: [] },
        { changeId: batchChange.id, spot: 3, label: "Neon title", range: { start: 140, end: 143 }, kind: "graphic", previous: [] },
      ] : [],
    }));
    // The engine takes the request: the store has the new task before the message box hears it was sent, as in the app.
    const createTask = vi.spyOn(api, "createTask").mockImplementation(async (projectId, body) => ({
      task: Task.parse({
        id: "task_revise_sonnet", projectId, kind: "edit", agent: "claude", instruction: body.instruction, state: "queued",
        createdBy: { type: "human", name: "Editor" }, changeIds: [], createdAt: "2026-11-24T10:05:00.000Z", context: body.context,
      }),
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const safeRows = () => [...container.querySelectorAll<HTMLButtonElement>('.review-low-body[aria-label="Safe edits"] ol > li > button')];
    const card = () => [container.querySelector(".edit-card-step-count")?.textContent, container.querySelector(".composer-aim-row")?.textContent?.includes("Hydrogen title")];
    expect(safeRows().map(r => r.dataset.batchCount)).toEqual(["4"]);

    // Open the group and step to its second edit, "Sonnet title".
    await act(async () => safeRows()[0]!.click());
    await act(async () => {});
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true, cancelable: true })); });
    await act(async () => {});
    expect(container.querySelector(".edit-card-step-count")?.textContent).toBe("2 of 4");
    expect(container.querySelector(".composer-aim-row")?.textContent).toContain("Sonnet title");

    // Send a revision of it.
    await act(async () => { useUiStore.getState().setAgentDraft("Make it bolder"); });
    await act(async () => {});
    const send = container.querySelector<HTMLButtonElement>(".composer-send")!;
    expect(send.disabled).toBe(false);
    await act(async () => send.click());
    await act(async () => {});
    await act(async () => {});
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createTask.mock.calls[0]![1].context).toMatchObject({ changeId: batchChange.id, editIndex: 1 });

    // The card is on the edit after it in the group, "Hydrogen title": second of the three still there.
    expect(card()).toEqual(["2 of 3", true]);
  });
  it("goes on to the next safe edit, not up to what needs review, when the edit was a safe edit on its own", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const baseTimeline = structuredClone(db.timelines[project.head!]!);
    const leadClip = baseTimeline.tracks[0]!.clips[0]!;
    if (leadClip.kind === "media") leadClip.sourceOut = leadClip.sourceIn + 180;
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const batchChange = {
      ...baseApproved, id: "chg_batch_revise", state: "approved" as const, taskId: "task_batch_revise", appliedVersion: project.head!,
      appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [], createdAt: "2026-11-24T10:00:00.000Z",
      description: "Added model titles.", ops: [],
    };
    const batchTask = Task.parse({
      id: "task_batch_revise", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Add titles for every model", state: "done", createdBy: { type: "human", name: "Editor" },
      changeIds: [batchChange.id], createdAt: "2026-11-24T10:00:00.000Z",
    });
    const batchThread = buildThreads({ changes: [batchChange], tasks: [batchTask], notes: [] })[0]!;
    const data: ProjectData = {
      id: PRJ, project, timeline: baseTimeline, media: project.media, changes: [batchChange], notes: [], renders: db.renders,
      tasks: [batchTask], taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    vi.spyOn(window, "matchMedia").mockImplementation(query => ({
      matches: false, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList));
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "summarizeBatches").mockResolvedValue({ summaries: {}, pending: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === batchThread.id ? [
        { changeId: batchChange.id, spot: 0, label: "Opening zoom", range: { start: 25, end: 28 }, kind: "zoom", previous: [] },
        { changeId: batchChange.id, spot: 1, label: "Rocket b-roll", range: { start: 60, end: 63 }, kind: "broll", previous: [] },
        { changeId: batchChange.id, spot: 2, label: "Hum taken out", range: { start: 100, end: 103 }, kind: "audio", previous: [] },
        { changeId: batchChange.id, spot: 3, label: "Sponsor segment", range: { start: 140, end: 143 }, kind: "insert", previous: [], check: "Is the sponsor in the right place?" },
      ] : [],
    }));
    // The engine takes the request: the store has the new task before the message box hears it was sent, as in the app.
    const createTask = vi.spyOn(api, "createTask").mockImplementation(async (projectId, body) => ({
      task: Task.parse({
        id: "task_revise_sonnet", projectId, kind: "edit", agent: "claude", instruction: body.instruction, state: "queued",
        createdBy: { type: "human", name: "Editor" }, changeIds: [], createdAt: "2026-11-24T10:05:00.000Z", context: body.context,
      }),
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const safeRows = () => [...container.querySelectorAll<HTMLButtonElement>('.review-low-body[aria-label="Safe edits"] ol > li > button')];
    const aim = () => container.querySelector(".composer-aim-row")?.textContent ?? "";
    expect(safeRows()).toHaveLength(3);

    // Open the second safe edit, "Rocket b-roll", from its row.
    const rocket = safeRows().find(r => r.textContent?.includes("Rocket b-roll"))!;
    await act(async () => rocket.click());
    await act(async () => {});
    expect(aim()).toContain("Rocket b-roll");

    // Send a revision of it.
    await act(async () => { useUiStore.getState().setAgentDraft("Use a different shot"); });
    await act(async () => {});
    const send = container.querySelector<HTMLButtonElement>(".composer-send")!;
    expect(send.disabled).toBe(false);
    await act(async () => send.click());
    await act(async () => {});
    await act(async () => {});
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createTask.mock.calls[0]![1].context).toMatchObject({ changeId: batchChange.id, editIndex: 1 });

    // The card goes on down Safe edits to the one after it, not up to the sponsor segment that needs review.
    expect(aim()).toContain("Hum taken out");
    expect(aim()).not.toContain("Sponsor segment");
  });
});
