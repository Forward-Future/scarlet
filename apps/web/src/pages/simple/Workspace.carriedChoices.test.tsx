// @vitest-environment happy-dom
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { Task } from "@scarlet/shared";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { api } from "../../lib/client";
import { useHostsStore } from "../../stores/hosts";
import { useProjectStore } from "../../stores/project";
import { SimpleWorkspace } from "../SimpleWorkspace";
import { createWorkspaceHarness, makeProjectData, readyProjectState, stubWorkspaceApi } from "./simpleWorkspace.testkit";

describe("revised dialogue-pass choice carry-over", () => {
  const env = createWorkspaceHarness({ hosts: true, matchMedia: true });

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
    const data = makeProjectData(db, { timeline, changes: [prevPass, revisedPass], notes: [], tasks: [originTask, reviseTask], taskEvents: {} });
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState(readyProjectState(data));
    stubWorkspaceApi(db);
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

    await act(async () => env.root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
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

    await act(async () => env.root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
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
