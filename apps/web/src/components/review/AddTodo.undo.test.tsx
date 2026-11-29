// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Task, Thread } from "@scarlet/shared";
import { recordUndo, undoLast, useUndoStore } from "../../lib/undo";
import { useProjectStore } from "../../stores/project";
import { AddTodo } from "./ThreadEdits";

vi.mock("../agent/AgentChip", async importOriginal => ({
  ...await importOriginal<typeof import("../agent/AgentChip")>(),
  useAgentAvailability: () => ({ effective: { agent: "claude", model: "opus" }, available: [], none: false, unavailableReason: "" }),
}));

let root: Root;
let container: HTMLDivElement;
const initialStore = useProjectStore.getState();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  useUndoStore.setState({ steps: [], undoing: undefined, error: undefined, notice: undefined });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState(initialStore, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("takes back an Add still on its way when ⌘Z is pressed before it is in, never the Keep before it", async () => {
  recordUndo({ kind: "keep", word: "Keep", projectId: "prj", threadId: "thr", refs: [{ changeId: "chg", spot: 0 }], edit: { changeId: "chg", spot: 0 } });
  let sent!: (task: Task) => void;
  const createTask = vi.fn(() => new Promise<Task>(resolve => { sent = resolve; }));
  useProjectStore.setState({ createTask } as never);
  const thread = { id: "thr" } as Thread;
  const onSent = (task: Task) => recordUndo({ kind: "revision", word: "Add", projectId: "prj", taskId: task.id, threadId: "thr", edit: { changeId: "chg", spot: 1 } });
  await act(async () => root.render(<AddTodo projectId="prj" thread={thread} target={{ changeId: "chg", editIndex: 1, label: "To do at 0:05", time: 5, clipIds: [] }}
    ask="A shot of the launch" onSent={onSent} />));
  const add = [...container.querySelectorAll("button")].find(b => /Add/.test(b.textContent ?? ""))!;
  await act(async () => add.click());
  expect(createTask).toHaveBeenCalledOnce();
  // ⌘Z before the request is in: it waits for the Add and takes that back.
  const revert = vi.fn(async () => {});
  const added = { id: "task_add", state: "succeeded", context: {} } as unknown as Task;
  const running = undoLast("prj", { changes: [], tasks: [added] }, revert);
  expect(useUndoStore.getState().notice).toMatchObject({ phase: "undoing", word: "add" });
  await act(async () => sent(added));
  expect(await running).toMatchObject({ kind: "revision", word: "Add", taskId: "task_add" });
  expect(useUndoStore.getState().steps.at(-1)).toMatchObject({ kind: "keep" });
});
