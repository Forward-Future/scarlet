// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyTimeline } from "@scarlet/timeline";
import { api } from "../../lib/client";
import type { Thread, ThreadEdit } from "@scarlet/shared";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useShownCut } from "../../stores/shownCut";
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
  usePlayerStore.setState({ playing: false });
  useProjectStore.setState({ current: null });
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

/** The page on one version of the video, which holds the one on screen while it plays, and a request with these changes. */
const onVersion = (head: string) => act(async () => useProjectStore.setState({ current: { id: "prj", project: { id: "prj", head, settings: { fps: 30 } },
  timeline: { ...emptyTimeline("prj"), version: head }, media: [] } as unknown as ProjectData }));
const saved = (id: string, fields: Partial<Thread["changes"][number]> = {}) => ({ id, state: "approved", ...fields }) as Thread["changes"][number];
const request = (...changes: Thread["changes"]): Thread => ({ id: "thread", title: "Zoom", tasks: [], changes, status: "done", createdAt: "", updatedAt: "" });
function Page({ thread }: { thread: Thread }) {
  view = useThreadTimeline("prj", useShownCut().head, thread, undefined, false);
  return null;
}
const show = (thread: Thread) => act(async () => root.render(<Page thread={thread} />));

it("keeps an open edit through a list for a version the window hasn't heard of, and lists that version once it has", async () => {
  let version = "v1";
  const read = vi.spyOn(api, "threadEdits").mockImplementation(async () => ({ version, edits: [{ ...edit, label: `Zoom on ${version}` }] }));
  await onVersion("v1");
  await show(request(saved("chg_1")));
  await act(async () => view.choose(view.edits[0]!));
  // Another request saves v2. A flag has this one's list read again before the news of v2 is in.
  version = "v2";
  await show(request(saved("chg_1", { flags: [{ spot: 0, check: "Look at the join.", taskId: "tsk_1", at: "2026-12-01T00:00:00Z" }] })));
  expect(read).toHaveBeenCalledTimes(2);
  expect({ open: view.selected?.label, error: view.error }).toEqual({ open: "Zoom on v1", error: undefined });
  await onVersion("v2");
  expect(view.selected?.label).toBe("Zoom on v2");
});

it("brings up the open edit's own revision while the video plays, also when its list came before the news of its version", async () => {
  let answer = { version: "v1", edits: [edit] };
  vi.spyOn(api, "threadEdits").mockImplementation(async () => answer);
  await onVersion("v1");
  await show(request(saved("chg_1")));
  await act(async () => view.choose(view.edits[0]!));
  usePlayerStore.setState({ playing: true });
  answer = { version: "v2", edits: [{ ...edit, changeId: "chg_2", label: "Slower zoom", previous: [{ changeId: "chg_1", spot: 0 }] }] };
  await show(request(saved("chg_1"), saved("chg_2")));
  expect(view.selected?.label).toBe("Zoom");
  await onVersion("v2");
  expect(view.selected?.label).toBe("Slower zoom");
});
