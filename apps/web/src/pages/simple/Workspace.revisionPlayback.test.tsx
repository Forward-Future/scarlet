// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fullRenderContext, Task } from "@scarlet/shared";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { buildThreads } from "../../lib/threads";
import { api } from "../../lib/client";
import { player } from "../../lib/player";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useHostsStore } from "../../stores/hosts";
import { useUiStore } from "../../stores/ui";
import { SimpleWorkspace } from "../SimpleWorkspace";

/** Tracks HTMLMediaElement play/pause state accurately in happy-dom without network playback. */
function stubMediaWithState() {
  const pausedByEl = new WeakMap<HTMLMediaElement, boolean>();
  Object.defineProperty(HTMLMediaElement.prototype, "readyState", { configurable: true, get: () => 4 });
  Object.defineProperty(HTMLMediaElement.prototype, "paused", {
    configurable: true,
    get(this: HTMLMediaElement) { return pausedByEl.get(this) ?? true; },
  });
  Object.defineProperty(HTMLMediaElement.prototype, "play", {
    configurable: true,
    value: vi.fn(function (this: HTMLMediaElement) {
      pausedByEl.set(this, false);
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    }),
  });
  Object.defineProperty(HTMLMediaElement.prototype, "pause", {
    configurable: true,
    value: vi.fn(function (this: HTMLMediaElement) {
      pausedByEl.set(this, true);
      this.dispatchEvent(new Event("pause"));
    }),
  });
  Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() });
}

function submitByEnter(container: HTMLElement) {
  const textarea = container.querySelector<HTMLTextAreaElement>(".composer-box textarea")!;
  expect(textarea).toBeTruthy();
  textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
}

describe("sending a revision while paused does not auto-play the video", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const oldUi = useUiStore.getState();
  const oldProject = useProjectStore.getState();
  const oldHosts = useHostsStore.getState();
  const oldPlayer = usePlayerStore.getState();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMediaWithState();
    localStorage.clear();
    useUiStore.setState({ ...oldUi, newLayout: true }, true);
    usePlayerStore.setState({ ...oldPlayer, time: 0, duration: 0, playing: false, rate: 1, shuttleRate: 0 }, true);
    vi.spyOn(window, "matchMedia").mockImplementation(query => ({
      matches: false, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      player.pause();
      root.unmount();
      player.detach();
    });
    container.remove();
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    useProjectStore.setState(oldProject, true);
    useHostsStore.setState(oldHosts, true);
    usePlayerStore.setState(oldPlayer, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setupProject(opts?: { newLayout?: boolean }) {
    if (opts?.newLayout !== undefined) useUiStore.setState({ newLayout: opts.newLayout });
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const baseTimeline = structuredClone(db.timelines[project.head!]!);
    const leadClip = baseTimeline.tracks[0]!.clips[0]!;
    if (leadClip.kind === "media") leadClip.sourceOut = leadClip.sourceIn + 180;
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const change = {
      ...baseApproved, id: "chg_rev_play", state: "approved" as const, taskId: "task_rev_play", appliedVersion: project.head!,
      appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [], createdAt: "2026-11-24T10:00:00.000Z",
      description: "Added titles and cuts.", ops: [],
    };
    const task = Task.parse({
      id: "task_rev_play", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Edit the video", state: "done", createdBy: { type: "human", name: "Editor" },
      changeIds: [change.id], createdAt: "2026-11-24T10:00:00.000Z",
    });
    const thread = buildThreads({ changes: [change], tasks: [task], notes: [] })[0]!;
    const data: ProjectData = {
      id: PRJ, project, timeline: baseTimeline, media: project.media, changes: [change], notes: [], renders: db.renders,
      tasks: [task], taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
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
    vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({
      timeline: { ...structuredClone(baseTimeline), version },
    }));
    let seq = 0;
    const createTask = vi.spyOn(api, "createTask").mockImplementation(async (projectId, body) => ({
      task: Task.parse({
        id: `task_rev_${++seq}`, projectId, kind: "edit", agent: "claude", instruction: body.instruction, state: "queued",
        createdBy: { type: "human", name: "Editor" }, changeIds: [], createdAt: `2026-11-24T10:0${seq}:00.000Z`, context: body.context,
      }),
    }));
    return { db, project, baseTimeline, change, task, thread, data, createTask };
  }

  it("keeps the video paused and seeks to the next edit when hitting Enter on a revision while paused", async () => {
    const { project, change, thread, createTask } = setupProject();
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === thread.id ? [
        { changeId: change.id, spot: 0, label: "Opening title", range: { start: 20, end: 24 }, kind: "graphic", previous: [], check: "Check timing" },
        { changeId: change.id, spot: 1, label: "Closing title", range: { start: 80, end: 84 }, kind: "graphic", previous: [], check: "Check contrast" },
      ] : [],
    }));

    const playSpy = vi.spyOn(player, "play");
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    // Open the first flagged edit; clicking it plays as usual.
    const firstRow = [...container.querySelectorAll<HTMLButtonElement>(".review-rail button")]
      .find(b => b.textContent?.includes("Opening title"))!;
    expect(firstRow).toBeTruthy();
    await act(async () => firstRow.click());
    await act(async () => {});
    expect(container.querySelector(".composer-aim-row")?.textContent).toContain("Opening title");

    // Pause the video, type a revision, and hit Enter.
    await act(async () => { player.pause(); });
    playSpy.mockClear();
    expect(player.isPlaying()).toBe(false);

    await act(async () => { useUiStore.getState().setAgentDraft("Make it bigger"); });
    await act(async () => {});
    await act(async () => { submitByEnter(container); });
    await act(async () => {});
    await act(async () => {});

    expect(createTask).toHaveBeenCalledTimes(1);
    // Card moves on to the second edit and seeks near it, without starting playback.
    expect(container.querySelector(".composer-aim-row")?.textContent).toContain("Closing title");
    expect(playSpy).not.toHaveBeenCalled();
    expect(player.isPlaying()).toBe(false);
    expect(usePlayerStore.getState().time).toBeGreaterThanOrEqual(75);
    expect(usePlayerStore.getState().time).toBeLessThanOrEqual(80);

    // Explicitly toggling Before and back to After on that paused edit plays normally again.
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", bubbles: true, cancelable: true })); });
    await act(async () => {});
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", bubbles: true, cancelable: true })); });
    await act(async () => {});
    expect(playSpy).toHaveBeenCalled();
  });

  it("still plays the next edit when hitting Enter on a revision while the video is actively playing", async () => {
    const { project, change, thread, createTask } = setupProject();
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === thread.id ? [
        { changeId: change.id, spot: 0, label: "Opening title", range: { start: 20, end: 24 }, kind: "graphic", previous: [], check: "Check timing" },
        { changeId: change.id, spot: 1, label: "Closing title", range: { start: 80, end: 84 }, kind: "graphic", previous: [], check: "Check contrast" },
      ] : [],
    }));

    const playSpy = vi.spyOn(player, "play");
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const firstRow = [...container.querySelectorAll<HTMLButtonElement>(".review-rail button")]
      .find(b => b.textContent?.includes("Opening title"))!;
    await act(async () => firstRow.click());
    await act(async () => {});

    // Ensure video is actively playing when the revision is submitted.
    await act(async () => { player.play(); });
    expect(player.isPlaying()).toBe(true);
    playSpy.mockClear();

    await act(async () => { useUiStore.getState().setAgentDraft("Make it bigger"); });
    await act(async () => {});
    await act(async () => { submitByEnter(container); });
    await act(async () => {});
    await act(async () => {});

    expect(createTask).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".composer-aim-row")?.textContent).toContain("Closing title");
    expect(playSpy).toHaveBeenCalled();
    expect(player.isPlaying()).toBe(true);
  });

  it("keeps the video paused when advancing to an applied cut after a revision submitted while paused", async () => {
    const { project, change, thread, createTask } = setupProject();
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === thread.id ? [
        { changeId: change.id, spot: 0, label: "First pause", range: { start: 20, end: 20 }, at: 20, kind: "cut", previous: [], check: "Tight cut",
          beforeCut: { version: "v_before_1", removed: { start: 20, end: 23 } } },
        { changeId: change.id, spot: 1, label: "Second pause", range: { start: 90, end: 90 }, at: 90, kind: "cut", previous: [], check: "Tight cut",
          beforeCut: { version: "v_before_2", removed: { start: 90, end: 93 } } },
      ] : [],
    }));

    const playSpy = vi.spyOn(player, "play");
    const auditionSpy = vi.spyOn(player, "audition");
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const firstRow = [...container.querySelectorAll<HTMLButtonElement>(".review-rail button")]
      .find(b => b.textContent?.includes("First pause"))!;
    await act(async () => firstRow.click());
    await act(async () => {});
    await act(async () => {});

    await act(async () => { player.pause(); });
    playSpy.mockClear();
    auditionSpy.mockClear();

    await act(async () => { useUiStore.getState().setAgentDraft("Leave half a second"); });
    await act(async () => {});
    await act(async () => { submitByEnter(container); });
    await act(async () => {});
    await act(async () => {});
    await act(async () => {});

    expect(createTask).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".composer-aim-row")?.textContent).toContain("Second pause");
    expect(auditionSpy).toHaveBeenCalled();
    expect(auditionSpy.mock.calls.at(-1)?.[2]).toBe(false);
    expect(auditionSpy.mock.calls.at(-1)?.[3]).toBe(true);
    expect(playSpy).not.toHaveBeenCalled();
    expect(player.isPlaying()).toBe(false);
    expect(usePlayerStore.getState().time).toBeGreaterThanOrEqual(85);
    expect(usePlayerStore.getState().time).toBeLessThanOrEqual(90);
  });

  it("keeps the video paused when advancing to the next call in a dialogue pass after a revision submitted while paused", async () => {
    const { db, project, baseTimeline } = setupProject();
    const passChange = {
      ...db.changes.find(c => c.state === "ready")!,
      id: "chg_pass_pause",
      intent: "suggestion" as const,
      state: "ready" as const,
      taskId: "task_pass_pause",
      fromVersion: project.head!,
      toVersion: "ver_pass_proposed",
      appliedVersion: undefined,
      cutChoices: undefined,
      cutAssessments: [
        { index: 0, verdict: "ask" as const, start: 18, end: 22, summary: "Cut the false start", reason: "Cut the false start", askOrder: 1 },
        { index: 1, verdict: "ask" as const, start: 70, end: 74, summary: "Cut the aside", reason: "Cut the aside", askOrder: 2 },
      ],
      cutReasons: [
        { start: 18, end: 22, reason: "Cut the false start" },
        { start: 70, end: 74, reason: "Cut the aside" },
      ],
    };
    const passTask = Task.parse({
      id: "task_pass_pause", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Clean up dialogue", state: "done", createdBy: { type: "human", name: "Editor" },
      changeIds: [passChange.id], createdAt: "2026-11-24T10:00:00.000Z",
    });
    const data: ProjectData = {
      id: PRJ, project, timeline: baseTimeline, media: project.media, changes: [passChange], notes: [], renders: db.renders,
      tasks: [passTask], taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useProjectStore.setState({ current: data });
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });
    vi.spyOn(api, "cutReview").mockResolvedValue({
      review: {
        original: baseTimeline,
        proposed: { ...structuredClone(baseTimeline), version: "ver_pass_proposed" },
        cuts: [{ removed: { start: 18, end: 22 } }, { removed: { start: 70, end: 74 } }],
      } as never,
    });
    const reviseSpy = vi.spyOn(api, "reviseChange").mockImplementation(async (changeId, body) => ({
      change: { ...passChange, id: changeId, state: "revising" as const },
      note: { id: "note_rev_call", projectId: PRJ, version: project.head!, time: 18, clipIds: [], text: body.text, author: { type: "human", name: "Editor" }, state: "open" as const },
      task: Task.parse({
        id: "task_rev_call", projectId: PRJ, kind: "revise", agent: "claude", instruction: body.text, state: "running",
        createdBy: { type: "human", name: "Editor" }, changeIds: [], createdAt: "2026-11-24T10:05:00.000Z",
        context: { changeId, cutIndex: 0, time: 18, end: 22 },
      }),
    }));

    const playSpy = vi.spyOn(player, "play");
    const auditionSpy = vi.spyOn(player, "audition");
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    await act(async () => {});

    const firstCall = [...container.querySelectorAll<HTMLButtonElement>(".review-rail button")]
      .find(b => b.textContent?.includes("Cut the false start"))!;
    expect(firstCall).toBeTruthy();
    await act(async () => firstCall.click());
    await act(async () => {});
    await act(async () => {});

    await act(async () => { player.pause(); });
    playSpy.mockClear();
    auditionSpy.mockClear();

    await act(async () => { useUiStore.getState().setAgentDraft("Keep the first word"); });
    await act(async () => {});
    await act(async () => { submitByEnter(container); });
    await act(async () => {});
    await act(async () => {});
    await act(async () => {});

    expect(reviseSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".composer-aim-row")?.textContent).toContain("Cut the aside");
    expect(auditionSpy).toHaveBeenCalled();
    expect(auditionSpy.mock.calls.at(-1)?.[2]).toBe(false);
    expect(auditionSpy.mock.calls.at(-1)?.[3]).toBe(true);
    expect(playSpy).not.toHaveBeenCalled();
    expect(player.isPlaying()).toBe(false);
  });

  it("keeps the video paused across an async cross-thread move even if the editor types or clicks while markers load", async () => {
    const { db, project, baseTimeline, createTask } = setupProject();
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const chgA = {
      ...baseApproved, id: "chg_thread_a", state: "approved" as const, taskId: "task_thread_a", appliedVersion: project.head!,
      appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [], createdAt: "2026-11-24T10:00:00.000Z",
      description: "Added title A.", ops: [],
    };
    const chgB = {
      ...baseApproved, id: "chg_thread_b", state: "approved" as const, taskId: "task_thread_b", appliedVersion: project.head!,
      appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [], createdAt: "2026-11-24T10:01:00.000Z",
      description: "Added title B.", ops: [],
    };
    const taskA = Task.parse({
      id: "task_thread_a", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Add title A", state: "done", createdBy: { type: "human", name: "Editor" },
      changeIds: [chgA.id], createdAt: "2026-11-24T10:00:00.000Z",
    });
    const taskB = Task.parse({
      id: "task_thread_b", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Add title B", state: "done", createdBy: { type: "human", name: "Editor" },
      changeIds: [chgB.id], createdAt: "2026-11-24T10:01:00.000Z",
    });
    const threads = buildThreads({ changes: [chgA, chgB], tasks: [taskA, taskB], notes: [] });
    const threadA = threads.find(t => t.changes.some(c => c.id === chgA.id))!;
    const threadB = threads.find(t => t.changes.some(c => c.id === chgB.id))!;
    const data: ProjectData = {
      id: PRJ, project, timeline: baseTimeline, media: project.media, changes: [chgA, chgB], notes: [], renders: db.renders,
      tasks: [taskA, taskB], taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useProjectStore.setState({ current: data });

    let releaseB: (() => void) | undefined;
    let holdB = false;
    const editsB = [{ changeId: chgB.id, spot: 0, label: "Title B", range: { start: 95, end: 99 }, kind: "graphic" as const, previous: [], check: "Check B" }];
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => {
      if (threadId === threadA.id) {
        return { version: project.head!, edits: [{ changeId: chgA.id, spot: 0, label: "Title A", range: { start: 15, end: 19 }, kind: "graphic", previous: [], check: "Check A" }] };
      }
      if (threadId === threadB.id && holdB) {
        await new Promise<void>(resolve => { releaseB = resolve; });
      }
      return { version: project.head!, edits: threadId === threadB.id ? editsB : [] };
    });

    const playSpy = vi.spyOn(player, "play");
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const rowA = [...container.querySelectorAll<HTMLButtonElement>(".review-rail button")]
      .find(b => b.textContent?.includes("Title A"))!;
    await act(async () => rowA.click());
    await act(async () => {});
    await act(async () => { player.pause(); });
    playSpy.mockClear();

    // Hold thread B's marker refresh when advancing from thread A, and simulate user input while it loads.
    holdB = true;
    await act(async () => { useUiStore.getState().setAgentDraft("Revise A"); });
    await act(async () => {});
    await act(async () => { submitByEnter(container); });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
      window.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    await act(async () => { releaseB?.(); });
    await act(async () => {});
    await act(async () => {});

    expect(createTask).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".composer-aim-row")?.textContent).toContain("Title B");
    expect(playSpy).not.toHaveBeenCalled();
    expect(player.isPlaying()).toBe(false);
  });

  it("keeps the video paused in the classic two-column layout too when revising while paused", async () => {
    const { project, change, thread, createTask } = setupProject({ newLayout: false });
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === thread.id ? [
        { changeId: change.id, spot: 0, label: "Opening title", range: { start: 20, end: 24 }, kind: "graphic", previous: [], check: "Check timing" },
        { changeId: change.id, spot: 1, label: "Closing title", range: { start: 80, end: 84 }, kind: "graphic", previous: [], check: "Check contrast" },
      ] : [],
    }));

    const playSpy = vi.spyOn(player, "play");
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const firstRow = [...container.querySelectorAll<HTMLButtonElement>(".simple-pass-list button, .simple-edit")]
      .find(b => b.textContent?.includes("Opening title"))!;
    expect(firstRow).toBeTruthy();
    await act(async () => firstRow.click());
    await act(async () => {});

    await act(async () => { player.pause(); });
    playSpy.mockClear();

    await act(async () => { useUiStore.getState().setAgentDraft("Make it bigger"); });
    await act(async () => {});
    await act(async () => { submitByEnter(container); });
    await act(async () => {});
    await act(async () => {});

    expect(createTask).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".edit-card")?.textContent).toContain("Check contrast");
    expect(playSpy).not.toHaveBeenCalled();
    expect(player.isPlaying()).toBe(false);
  });
});
