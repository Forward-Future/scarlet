// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { threadEditList, type Thread, type ThreadEdit } from "@scarlet/shared";
import { api } from "../../lib/client";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { buildThreads } from "../../lib/threads";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { registerLivePlayer, setPlaybackScope, useShownCutStore } from "../../stores/shownCut";
import { useThreadEdits } from "./threadEditState";
import { useThreadTimeline } from "./useThreadTimeline";

let root: Root, container: HTMLDivElement, data: ProjectData, thread: Thread, edits: ThreadEdit[], kept: number;
/** The cut the engine is on, and the reads that have reached it. It answers for the cut it was on then. */
let engine: string, out: (() => void)[], leave: () => void;
let list: ReturnType<typeof useThreadEdits>, opened: ReturnType<typeof useThreadTimeline>;
const initialStore = useProjectStore.getState(), initialPlayer = usePlayerStore.getState();

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  data = { id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: db.changes, notes: db.notes,
    renders: [], tasks: db.tasks, taskEvents: db.taskEvents, versions: db.versions[PRJ]! };
  thread = buildThreads(data).find(t => t.changes.some(c => c.id === "chg_approved_2"))!;
  edits = threadEditList(thread) as ThreadEdit[];
  kept = edits.filter(e => !e.rejected).length;
  engine = project.head!;
  out = [];
  await act(async () => { useProjectStore.setState({ current: data, status: "ready" }); });
});
afterEach(async () => {
  leave();
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState(initialStore, true);
  usePlayerStore.setState(initialPlayer, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Probe({ request }: { request: Thread }) {
  list = useThreadEdits(PRJ, request, true);
  opened = useThreadTimeline(PRJ, useShownCutStore(s => s.head), request, undefined, false);
  return null;
}
const render = (request: Thread) => act(async () => root.render(<Probe request={request} />));
const answer = async () => { for (let i = 0; i < 6; i++) await act(async () => { out.splice(0).forEach(done => done()); await new Promise(r => setTimeout(r, 0)); }); };
/** Play, with a player that takes in every new cut but `held`. */
const play = async (held: string) => {
  setPlaybackScope("working");
  leave = registerLivePlayer({ tryLiveUpdate: (_shown, next) => next.version !== held });
  await act(async () => usePlayerStore.setState({ playing: true }));
};
const save = (head: string) => act(async () => {
  engine = head;
  const current = useProjectStore.getState().current!;
  useProjectStore.setState({ current: { ...current, project: { ...data.project, head }, timeline: { ...data.timeline!, version: head } } });
});

it.each([["", false], [" that has none yet", true]])("keeps the edits of a request%s while the video plays and the player holds back the cut after its own", async (_name, first) => {
  const before = data.project.head!;
  vi.spyOn(api, "threadEdits").mockImplementation(() => new Promise(resolve => {
    const version = engine;
    out.push(() => resolve({ version, edits: first && version === before ? [] : edits }));
  }));
  await render(first ? { ...thread, changes: [] } : thread);
  await answer();
  await play("H2");
  // Its change arrives, then the new cut, then another request's, which the player holds back.
  engine = "H1";
  await render({ ...thread, changes: thread.changes.map((c, i) => i ? c : { ...c, appliedVersion: "H1" }) });
  await save("H1");
  await save("H2");
  await answer();
  expect(useShownCutStore.getState().head).toBe("H1");
  expect([list.listed.length, list.located?.length, !!opened.located, opened.loading]).toEqual([kept, kept, true, false]);
});

it("keeps a request's marks while the video plays and others save three edits within its read, the last held back", async () => {
  vi.spyOn(api, "threadEdits").mockImplementation(() => new Promise(resolve => {
    const version = engine;
    out.push(() => resolve({ version, edits }));
  }));
  await render(thread);
  await answer();
  await play("H3");
  for (const head of ["H1", "H2", "H3"]) await save(head);
  await answer();
  expect(useShownCutStore.getState().head).toBe("H2");
  expect([list.located?.length, list.settled]).toEqual([kept, true]);
});
