// @vitest-environment happy-dom
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { REVISED_CHECK, Task, type ThreadEdit } from "@scarlet/shared";
import { buildDb, PRJ } from "../../../lib/mock/fixtures";
import { buildThreads } from "../../../lib/threads";
import { RailStore, ReviewRailContext } from "../railStore";
import type { ChatActions, OpenList } from "../types";
import { PassSummary } from "./PassSummaryBeta";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const actions: ChatActions = {
  listen: vi.fn(), play: vi.fn(), playEdit: vi.fn(), openEdit: vi.fn(), review: vi.fn(), stopShowing: vi.fn(),
  listOpen: vi.fn(), lightMark: vi.fn(), reply: vi.fn(), revise: vi.fn(),
};

it("counts on Needs review a pass's edit Scarlet didn't flag while the request about it has stopped to ask the editor", async () => {
  const db = buildDb();
  const base = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
  const change = { ...base, id: "chg_pass_asks", taskId: "task_pass_asks", noteIds: [], description: "Tightened the dialogue.", ops: [] };
  const passTask = Task.parse({
    id: "task_pass_asks", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Tighten the dialogue", state: "done",
    createdBy: { type: "human", name: "Editor" }, changeIds: [change.id], createdAt: "2026-11-24T10:00:00.000Z",
  });
  const threadId = buildThreads({ changes: [change], tasks: [passTask], notes: [] })[0]!.id;
  // The editor asked for a change to the cut Scarlet didn't flag, and Scarlet has stopped to ask them something.
  const asking = Task.parse({
    id: "task_asks_about_safe", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Leave a breath here", state: "waiting_for_user",
    question: "Before or after the word?", createdBy: { type: "human", name: "Editor" }, changeIds: [], createdAt: "2026-11-24T10:05:00.000Z",
    context: { threadId, changeId: change.id, editIndex: 1, message: "Leave a breath here" },
  });
  const thread = buildThreads({ changes: [change], tasks: [passTask, asking], notes: [] }).find(t => t.id === threadId)!;
  expect(thread.tasks.map(t => t.id)).toContain(asking.id);
  const edits: Omit<ThreadEdit, "at">[] = [
    { changeId: change.id, spot: 0, label: "Cut the false start", range: { start: 5, end: 8 }, previous: [], check: "Check the join." },
    { changeId: change.id, spot: 1, label: "Cut the long pause", range: { start: 20, end: 22 }, previous: [] },
    { changeId: change.id, spot: 2, label: "Cut the repeat", range: { start: 30, end: 32 }, previous: [] },
  ];
  const store = new RailStore();
  function Block() {
    const list = useState<OpenList>(undefined);
    const listedNeed = useRef(new Set<string>());
    return <ReviewRailContext.Provider value={store}>
      <PassSummary projectId={PRJ} thread={thread} edits={edits} actions={actions} list={list} listedNeed={listedNeed} listLoaded />
    </ReviewRailContext.Provider>;
  }
  await act(async () => root.render(<Block />));
  await act(async () => {});

  const view = store.view();
  // Both rows are Needs review's: the flagged cut, and the one that says Needs your answer.
  expect(view.sections.you.map(r => [r.label, r.word])).toEqual([["Cut the false start", undefined], ["Cut the long pause", "Needs your answer"]]);
  expect(view.sections.low.map(r => r.label)).toEqual(["Cut the repeat"]);
  // And Needs review counts them both.
  expect(view.sections.you.map(r => r.countsAsNeed)).toEqual([true, true]);
  expect([view.need, store.total("you")]).toEqual([2, 2]);
  store.dispose();
});

it("does not mark a first-version B-roll or graphic fulfilled from a to-do as v2 in Needs review, and marks its later revision as v2", async () => {
  const db = buildDb();
  const base = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
  const change = { ...base, id: "chg_broll_add", taskId: "task_broll_add", noteIds: [], description: "Added B-roll.", ops: [] };
  const task = Task.parse({
    id: "task_broll_add", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Suggest B-roll", state: "done",
    createdBy: { type: "human", name: "Editor" }, changeIds: [change.id], createdAt: "2026-11-30T10:00:00.000Z",
  });
  const thread = buildThreads({ changes: [change], tasks: [task], notes: [] })[0]!;
  const edits: Omit<ThreadEdit, "at">[] = [
    { changeId: "chg_broll_1", spot: 0, label: "Online payment checkout", range: { start: 78, end: 84 }, kind: "overlay",
      previous: [{ changeId: "chg_todos", spot: 0 }], priorMarkers: 1, check: REVISED_CHECK },
    { changeId: "chg_broll_2", spot: 0, label: "Added a researcher testing a sample", range: { start: 837, end: 842 }, kind: "broll",
      previous: [{ changeId: "chg_todos", spot: 1 }, { changeId: "chg_todo_v2", spot: 0 }], priorMarkers: 2, check: REVISED_CHECK },
    { changeId: "chg_gfx_rev", spot: 0, label: "A completed Sudoku beside an unfinished one", range: { start: 246, end: 251 }, kind: "graphic",
      previous: [{ changeId: "chg_todos", spot: 2 }, { changeId: "chg_gfx_1", spot: 0 }], priorMarkers: 1, check: REVISED_CHECK },
  ];
  const store = new RailStore();
  function Block() {
    const list = useState<OpenList>(undefined);
    const listedNeed = useRef(new Set<string>());
    return <ReviewRailContext.Provider value={store}>
      <PassSummary projectId={PRJ} thread={thread} edits={edits} actions={actions} list={list} listedNeed={listedNeed} listLoaded />
    </ReviewRailContext.Provider>;
  }
  await act(async () => root.render(<Block />));
  await act(async () => {});

  const view = store.view();
  expect(view.sections.you.map(r => [r.label, r.version, r.value])).toEqual([
    ["Online payment checkout", 0, "Overlay"],
    ["A completed Sudoku beside an unfinished one", 2, "Graphic"],
    ["Added a researcher testing a sample", 0, "B-roll"],
  ]);
  store.dispose();
});
