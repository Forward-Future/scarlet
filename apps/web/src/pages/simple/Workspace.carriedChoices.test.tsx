// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fullRenderContext, Task } from "@scarlet/shared";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { api } from "../../lib/client";
import { useHostsStore } from "../../stores/hosts";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { SimpleWorkspace } from "../SimpleWorkspace";

function stubMedia() {
  Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: vi.fn(() => Promise.resolve()) });
  Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() });
}

describe("revised dialogue-pass choice carry-over", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const oldUi = useUiStore.getState();
  const oldProject = useProjectStore.getState();
  const oldHosts = useHostsStore.getState();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMedia();
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    vi.spyOn(window, "matchMedia").mockImplementation(query => ({
      matches: false, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList));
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

  function setup(revisedInitialChoices: Array<{ index: number; start: number; end: number; choice: "keep" | "cut" }> | undefined) {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const timeline = structuredClone(db.timelines[project.head!]!);
    const template = db.changes.find(c => c.id === "chg_ready")!;
    const assessments = [
      { index: 0, start: 1, end: 2, verdict: "ask" as const, reason: "Pause before intro." },
      { index: 1, start: 4, end: 5, verdict: "ask" as const, reason: "False start." },
    ];
    const originTask = Task.parse({
      id: "task_pass_1", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Clean up dialogue", state: "done", createdBy: { type: "human", name: "Editor" },
      changeIds: ["chg_pass_1"], createdAt: "2026-11-24T10:00:00.000Z",
    });
    const reviseTask = Task.parse({
      id: "task_pass_revise", projectId: PRJ, kind: "revise", agent: "claude",
      instruction: "Tighten cut 0", state: "done", createdBy: { type: "human", name: "Editor" },
      changeIds: ["chg_pass_2"], context: { changeId: "chg_pass_1", cutIndex: 0 },
      createdAt: "2026-11-24T10:01:00.000Z",
    });
    const prevPass = {
      ...template, id: "chg_pass_1", intent: "suggestion" as const, state: "rejected" as const,
      taskId: originTask.id, fromVersion: project.head!, cutAssessments: assessments,
      cutChoices: [
        { index: 0, start: 1, end: 2, choice: "cut" as const },
        { index: 1, start: 4, end: 5, choice: "keep" as const },
      ],
      createdAt: "2026-11-24T10:00:00.000Z",
    };
    const revisedPass = {
      ...template, id: "chg_pass_2", intent: "suggestion" as const, state: "ready" as const,
      taskId: reviseTask.id, fromVersion: project.head!, cutAssessments: assessments,
      cutChoices: revisedInitialChoices,
      createdAt: "2026-11-24T10:01:00.000Z",
    };
    const data: ProjectData = {
      id: PRJ, project, timeline, media: project.media,
      changes: [prevPass, revisedPass], notes: [], renders: db.renders,
      tasks: [originTask, reviseTask], taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "cutReview").mockResolvedValue({
      review: { cuts: [0, 1].map(i => ({ at: i, removed: { start: i, end: i + 1 }, beforeClip: 0 })),
        original: timeline, proposed: timeline, firstCut: false },
    });
    const saveCutChoices = vi.spyOn(api, "saveCutChoices").mockImplementation(async (id, body) => {
      const current = useProjectStore.getState().current!;
      const change = current.changes.find(c => c.id === id)!;
      const updated = {
        ...change,
        cutChoices: body.choices.map(({ index, choice }) => ({ index, choice, start: index, end: index + 1 })),
      };
      useProjectStore.setState({ current: { ...current, changes: current.changes.map(c => c.id === id ? updated : c) } });
      return { change: updated };
    });
    return { saveCutChoices };
  }

  it("carries over prior choices once and does not restore them on later task updates after undo", async () => {
    const { saveCutChoices } = setup(undefined);

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    expect(saveCutChoices).toHaveBeenCalledTimes(1);
    expect(saveCutChoices.mock.calls[0]![0]).toBe("chg_pass_2");
    expect(saveCutChoices.mock.calls[0]![1].choices).toEqual([{ index: 1, choice: "keep" }]);

    // Simulate undoing all choices on the revised pass, followed by an unrelated task update.
    await act(async () => {
      const current = useProjectStore.getState().current!;
      useProjectStore.setState({
        current: {
          ...current,
          changes: current.changes.map(c => c.id === "chg_pass_2" ? { ...c, cutChoices: [] } : c),
          tasks: [...current.tasks],
        },
      });
    });
    await act(async () => {});
    expect(saveCutChoices).toHaveBeenCalledTimes(1);
  });

  it("does not restore prior choices after clearing a revised pass that already mounted with choices", async () => {
    const { saveCutChoices } = setup([{ index: 1, start: 4, end: 5, choice: "keep" }]);

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    expect(saveCutChoices).not.toHaveBeenCalled();

    await act(async () => {
      const current = useProjectStore.getState().current!;
      useProjectStore.setState({
        current: {
          ...current,
          changes: current.changes.map(c => c.id === "chg_pass_2" ? { ...c, cutChoices: [] } : c),
          tasks: [...current.tasks],
        },
      });
    });
    await act(async () => {});
    expect(saveCutChoices).not.toHaveBeenCalled();
  });
});
