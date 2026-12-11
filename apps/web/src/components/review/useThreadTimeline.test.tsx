// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../lib/client";
import type { Thread, ThreadEdit } from "@scarlet/shared";
import { markedRangeOf, useUiStore, type MarkedRange } from "../../stores/ui";
import { useThreadTimeline } from "./useThreadTimeline";

let root: Root;
let container: HTMLDivElement;
let view: ReturnType<typeof useThreadTimeline>;

function Probe() {
  view = useThreadTimeline("prj", null, undefined, undefined, false);
  return null;
}

const edit: ThreadEdit = { changeId: "chg_1", spot: 0, label: "Zoom", range: { start: 11, end: 14 }, previous: [] };
const marked: MarkedRange = { start: 42, end: 51, version: "v_1", clipIds: [] };

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  useUiStore.setState({ agentContext: null, agentDraft: "" });
  await act(async () => root.render(<Probe />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useUiStore.setState({ agentContext: null, agentDraft: "" });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps a stretch marked on the ruler when an edit is opened from the timeline with an empty box", async () => {
  useUiStore.setState({ agentContext: { time: marked.start, end: marked.end, clipIds: [], markedRange: marked } });
  await act(async () => view.choose(edit));
  expect(markedRangeOf(useUiStore.getState().agentContext)).toEqual(marked);
});

it("keeps the stretch on a message being written when the timeline aims it at an edit", async () => {
  useUiStore.setState({ agentDraft: "tighten this", agentContext: { time: marked.start, end: marked.end, clipIds: [], markedRange: marked } });
  await act(async () => view.choose(edit));
  const context = useUiStore.getState().agentContext;
  expect(context).toMatchObject({ changeId: "chg_1", editIndex: 0, time: 11, end: 14, markedRange: marked });
});

it("still clears a plain aim when an edit is opened from the timeline with an empty box", async () => {
  useUiStore.setState({ agentContext: { time: 7, clipIds: [] } });
  await act(async () => view.choose(edit));
  expect(useUiStore.getState().agentContext).toBeNull();
});

it("opens only the latest selected cut comparison and ignores an earlier response arriving late", async () => {
  const thread: Thread = { id: "thread", title: "Pass", tasks: [], changes: [], status: "done", createdAt: "", updatedAt: "" };
  const cuts = [0, 1].map(spot => ({ ...edit, spot, comparisonPending: true,
    beforeCut: { version: "original", removed: { start: 10 + spot, end: 11 + spot } } }));
  const pending = new Map<number, () => void>();
  const load = vi.spyOn(api, "threadEdits").mockImplementation(async (_project, _thread, before) => {
    if (typeof before !== "object") return { version: "head", edits: cuts };
    await new Promise<void>(resolve => pending.set(before.spot, resolve));
    return { version: "head", edits: cuts.map(c => c.spot === before.spot
      ? { ...c, comparisonPending: undefined, beforeCut: { ...c.beforeCut, version: "rebuilt-" + c.spot } } : c) };
  });
  function Project() {
    view = useThreadTimeline("prj", "head", thread, undefined, false);
    return null;
  }
  await act(async () => root.render(<Project />));
  expect(load).toHaveBeenCalledWith("prj", "thread", "list");
  await act(async () => view.choose(view.edits[0]!));
  expect(view.selected).toBeUndefined();
  expect(view.loading).toBe(true);
  await act(async () => view.choose(view.edits[1]!));
  await act(async () => pending.get(1)!());
  expect(view.selected?.beforeCut?.version).toBe("rebuilt-1");
  await act(async () => pending.get(0)!());
  expect(view.selected?.beforeCut?.version).toBe("rebuilt-1");
});
