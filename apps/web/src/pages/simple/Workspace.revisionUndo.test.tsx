// @vitest-environment happy-dom
// The engine states used here are the ones apps/server/src/services/revisionUndo.test.ts checks.
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TAKEN_BACK, Task } from "@scarlet/shared";
import { applyOps, type Change } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useUndoStore } from "../../lib/undo";
import { useHostsStore } from "../../stores/hosts";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { SimpleWorkspace } from "../SimpleWorkspace";
import { createWorkspaceHarness, makeProjectData, readyProjectState, stubWorkspaceApi } from "./simpleWorkspace.testkit";

const task = (id: string, more: Record<string, unknown> = {}) => Task.parse({ id, projectId: PRJ, kind: "edit", agent: "claude", instruction: "Tighten the interview",
  state: "done", createdBy: { type: "human", name: "Editor" }, changeIds: [], createdAt: "2026-11-24T10:00:00.000Z", ...more });

describe("revisions sent from a call's card", () => {
  const env = createWorkspaceHarness({ hosts: true, matchMedia: true });
  afterEach(() => useUndoStore.setState({ steps: [], undoing: undefined, error: undefined, notice: undefined }));
  const mount = (key = "a") => act(async () => env.root.render(<MemoryRouter><SimpleWorkspace key={key} /></MemoryRouter>));
  const tick = () => act(async () => { await new Promise(r => setTimeout(r, 20)); });
  const rows = () => [...env.container.querySelectorAll<HTMLButtonElement>(".review-rail-list button.simple-edit")];

  function setup() {
    const db = buildDb();
    const data = makeProjectData(db);
    const cuts = [{ start: 4, end: 5 }, { start: 8, end: 9 }];
    const ops = [...cuts].reverse().map(c => ({ op: "rippleDelete" as const, ...c }));
    const pass = { ...data.changes.find(c => c.id === "chg_approved_2")!, id: "pass_review", taskId: "request", threadId: "request", state: "ready" as const,
      intent: "suggestion" as const, fromVersion: data.project.head!, toVersion: "after", timelineEdits: undefined, appliedReview: undefined, ops,
      cutReasons: cuts.map(c => ({ ...c, reason: "Repeated line" })), cutChoices: undefined,
      cutAssessments: cuts.map((c, index) => ({ ...c, index, verdict: "ask" as const, reason: `Check ${index}?`, askOrder: index + 1 })),
      createdAt: "2026-11-24T10:00:00.000Z" } as Change;
    stubWorkspaceApi(db, { emptyThreadEdits: data.project.head! });
    vi.mocked(api.cutReview).mockResolvedValue({ review: { original: data.timeline!, proposed: applyOps(data.timeline!, ops), firstCut: false,
      cuts: cuts.map(removed => ({ at: removed.start, beforeClip: 0, removed })) } });
    useHostsStore.setState({ hosts: db.hosts });
    const origin = task("request", { changeIds: [pass.id] });
    const revision = task("rev", { kind: "revise", instruction: "Start later", createdAt: "2026-11-24T10:01:00.000Z",
      context: { threadId: "request", changeId: pass.id, cutIndex: 0, time: 4, end: 5 } });
    const next = { ...pass, id: "next_review", taskId: "rev", toVersion: "after2", createdAt: "2026-11-24T10:02:00.000Z" } as Change;
    const prior = { ...pass, state: "revising", revisionFrom: { state: "ready", taskId: "rev" } } as Change;
    return { db, data, pass, origin, revision, next, prior };
  }

  it("undoing a landed revision of one call brings back every call of the pass", async () => {
    const { db, data, pass, origin, revision, next, prior } = setup();
    useProjectStore.setState(readyProjectState({ ...data, tasks: [origin], changes: [pass], notes: [], taskEvents: {} }));
    const revise = vi.spyOn(api, "reviseChange").mockResolvedValue({ change: prior, note: db.notes[0]!, task: { ...revision, state: "queued" } });
    const reject = vi.spyOn(api, "rejectChange").mockImplementation(async id => {
      const change = { ...next, id, state: "rejected" as const, rejectReason: TAKEN_BACK };
      useProjectStore.getState().applyEvent({ type: "change.updated", projectId: PRJ, change: pass });
      useProjectStore.getState().applyEvent({ type: "change.updated", projectId: PRJ, change });
      return { change };
    });
    const reopen = vi.spyOn(api, "reopenChange").mockResolvedValue({ change: pass });
    await mount();
    await tick();
    expect(rows()).toHaveLength(2);
    await act(async () => rows()[0]!.click());
    await act(async () => useUiStore.getState().setAgentDraft("Start later"));
    await act(async () => env.container.querySelector<HTMLButtonElement>(".composer-send")!.click());
    await tick();
    expect(revise).toHaveBeenCalledOnce();
    expect(useUndoStore.getState().steps).toMatchObject([{ kind: "revision", taskId: "rev" }]);
    await act(async () => {
      const now = useProjectStore.getState().current!;
      useProjectStore.setState({ current: { ...now, changes: [prior, next], tasks: [origin, { ...revision, changeIds: [next.id] }] } });
    });
    await tick();
    expect(rows()).toHaveLength(2);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", metaKey: true, ctrlKey: true, bubbles: true, cancelable: true })); });
    await tick();
    expect(reject).toHaveBeenCalledExactlyOnceWith(next.id, TAKEN_BACK);
    expect(reopen).not.toHaveBeenCalled();
    expect(useUndoStore.getState().steps).toEqual([]);
    expect(useUndoStore.getState().error).toBeUndefined();
    expect(rows()).toHaveLength(2);
  });

  it("the call being revised stays with Scarlet after another call's edge is moved", async () => {
    const { data, origin, revision, next, prior } = setup();
    useProjectStore.setState(readyProjectState({ ...data, tasks: [origin, { ...revision, state: "running", startedAt: new Date().toISOString() }],
      changes: [prior], notes: [], taskEvents: {} }));
    const dragged = { ...next, taskId: undefined, adjustedCut: { changeId: prior.id, index: 1 } } as Change;
    const drag = vi.spyOn(api, "reviseStagedCut").mockImplementation(async () => {
      useProjectStore.getState().applyEvent({ type: "change.updated", projectId: PRJ, change: { ...prior, replacedBy: dragged.id } });
      return { change: dragged, index: 1 };
    });
    await mount();
    await tick();
    await act(async () => rows().find(r => r.textContent?.includes("Check 1"))!.click());
    await tick();
    const handle = env.container.querySelector<HTMLElement>('[data-cut-handle="start"]')!;
    await act(async () => { handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", shiftKey: true, bubbles: true })); });
    await tick();
    expect(drag).toHaveBeenCalledOnce();
    expect(drag.mock.calls[0]!.slice(0, 2)).toEqual([prior.id, 1]);
    expect(rows().map(r => r.textContent)).toEqual([expect.stringContaining("Check 1")]);
    expect(env.container.textContent).toMatch(/Working\s*1/);
  });
});
