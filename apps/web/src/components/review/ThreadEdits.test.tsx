// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { buildThreads, ScarletApiError, threadEditList, type VersionSummary } from "@scarlet/shared";
import { api } from "../../lib/client";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { READ_AGAIN_AFTER_MS } from "../../stores/projectHelpers";
import { addInstruction, RejectEdit, rejectInstruction, ThreadStatus } from "./ThreadEdits";
import { revisionWord, useThreadEdits } from "./threadEditState";
import { ProjectDeskContext } from "../shell/ProjectDeskContext";
import { ProjectTabCache } from "../../stores/projectTabCache";
import type { Thread, ThreadEdit } from "@scarlet/shared";

let root: Root;
let container: HTMLDivElement;
let data: ProjectData;
const initialStore = useProjectStore.getState();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  data = {
    id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: db.changes, notes: db.notes,
    renders: [], tasks: db.tasks, taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState(initialStore, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const click = (element: Element) => act(async () => (element as HTMLElement).click());

it("loads the latest history to show Undone if the head changed during the first read", async () => {
  const thread = buildThreads(data).find(t => t.changes.some(c => c.id === "chg_approved_2"))!;
  // The working cut after an undo elsewhere: a new head on top of this thread's version.
  const moved = { ...data.project, head: "ver_4" };
  const after: VersionSummary[] = [...data.versions!.map(v => ({ ...v, isHead: false })),
    { version: "ver_4", parent: "ver_3", revertsVersion: "ver_3", name: "Main", changeId: null, description: "Undo · Trim the pause", duration: 16, isHead: true, createdAt: new Date().toISOString() }];
  let deliver!: (list: { versions: VersionSummary[] }) => void;
  const asked = vi.spyOn(api, "versions").mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }))
    .mockResolvedValue({ versions: after });
  vi.spyOn(api, "workspace").mockResolvedValue({ project: moved, timeline: { ...data.timeline!, version: "ver_4" } });
  // The list isn't loaded yet, so the history lookup is on its way when the head moves.
  useProjectStore.setState({ current: { ...data, versions: undefined }, status: "ready" });
  await act(async () => root.render(<ThreadStatus thread={thread} hasEdits />));
  expect(asked).toHaveBeenCalledTimes(1);
  await act(() => useProjectStore.getState().refreshHead(PRJ));
  // The store drops the list that was asked for under the old head, and leaves it unset.
  await act(async () => deliver({ versions: data.versions! }));
  expect(asked).toHaveBeenCalledTimes(2);
  expect(useProjectStore.getState().current!.versions).toEqual(after);
  expect(container.textContent).toBe("Undone");
});

it("shows a previously filed thread without offering thread actions", async () => {
  const thread = buildThreads(data).find(t => t.changes.some(c => c.id === "chg_approved_2"))!;
  useProjectStore.setState({ current: data, status: "ready" });
  await act(async () => root.render(<ThreadStatus thread={thread} hasEdits />));
  // With nothing to report there is nothing at all.
  expect(container.innerHTML).toBe("");
  // A thread filed earlier still says so.
  const filed = { ...data, project: { ...data.project, completedThreads: { [thread.id]: JSON.stringify([thread.tasks.at(-1)?.id, thread.changes.at(-1)?.id, thread.updatedAt]) } } };
  await act(async () => { useProjectStore.setState({ current: filed }); });
  expect(container.textContent).toBe("Filed");
});

it("reads a request's edits again for a new working cut only while they are needed, and keeps the last ones meanwhile", async () => {
  const thread = buildThreads(data).find(t => t.changes.some(c => c.id === "chg_approved_2"))!;
  const [first, ...rest] = threadEditList(thread) as ThreadEdit[];
  expect(rest.length).toBeGreaterThan(0);
  const read = vi.spyOn(api, "threadEdits").mockImplementation(async () =>
    ({ version: useProjectStore.getState().current!.project.head!, edits: useProjectStore.getState().current!.project.head === "ver_4" ? [first!, ...rest] : [first!] }));
  let shown: number[] = [];
  let current = false;
  function Probe({ thread, needed }: { thread: Thread; needed: boolean }) {
    const { listed, located } = useThreadEdits(PRJ, thread, needed);
    shown.push(listed.length);
    current = !!located;
    return null;
  }
  useProjectStore.setState({ current: data, status: "ready" });
  // Out of view from the start, the list is still read once.
  await act(async () => root.render(<Probe thread={thread} needed={false} />));
  expect(read).toHaveBeenCalledOnce();
  expect(shown.at(-1)).toBe(1);
  // A new working cut: out of view, nothing is read, and the list it had stays.
  shown = [];
  await act(async () => { useProjectStore.setState({ current: { ...data, project: { ...data.project, head: "ver_4" } } }); });
  expect(read).toHaveBeenCalledOnce();
  expect(shown).not.toContain(0);
  expect(shown.at(-1)).toBe(1);
  // The list it kept isn't the engine's for this working cut, so nothing on the timeline is placed from it.
  expect(current).toBe(false);
  // Back in view, it is read for the working cut it is on.
  await act(async () => root.render(<Probe thread={thread} needed />));
  expect(read).toHaveBeenCalledTimes(2);
  expect(shown.at(-1)).toBe(1 + rest.length);
  expect(current).toBe(true);
  // In view, each new working cut is read at once.
  await act(async () => { useProjectStore.setState({ current: { ...data, project: { ...data.project, head: "ver_5" } } }); });
  expect(read).toHaveBeenCalledTimes(3);
  // Out of view again, a change to the request's own edits is still read: only a new working cut is waited out.
  await act(async () => root.render(<Probe thread={thread} needed={false} />));
  expect(read).toHaveBeenCalledTimes(3);
  const changed = { ...thread, changes: thread.changes.map((c, i) => i ? c : { ...c, appliedVersion: "ver_5" }) };
  await act(async () => root.render(<Probe thread={changed} needed={false} />));
  expect(read).toHaveBeenCalledTimes(4);
});

it("restores only the latest edit list for each request in a tab, matching both the cut and review flags", async () => {
  const cache = new ProjectTabCache();
  const desk = { cache, leavingForLibrary() {}, reportStatus() {} };
  const thread = buildThreads(data).find(t => t.changes.some(c => c.id === "chg_approved_2"))!;
  const other = { ...thread, id: "other" };
  const edits = threadEditList(thread);
  const lists = cache.forProject(PRJ).threadEdits;
  vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) =>
    ({ version: useProjectStore.getState().current!.project.head, edits: threadId === other.id ? edits.slice(0, 1) : edits }));
  const shown: number[] = [];
  function Probe({ request }: { request: Thread }) {
    const { listed } = useThreadEdits(PRJ, request);
    shown.push(listed.length);
    return null;
  }
  async function open(request: Thread) {
    await act(async () => root.render(null));
    shown.length = 0;
    await act(async () => root.render(<ProjectDeskContext.Provider value={desk}><Probe request={request} /></ProjectDeskContext.Provider>));
    return shown[0];
  }
  useProjectStore.setState({ current: data, status: "ready" });
  expect(await open(other)).toBe(0);
  expect(await open(thread)).toBe(0);
  for (const head of ["cut-2", "cut-3", "cut-4"]) {
    await act(async () => useProjectStore.setState({ current: { ...data, project: { ...data.project, head } } }));
  }
  expect(lists.size).toBe(2);
  expect(await open(thread)).toBe(edits.length);
  expect(await open(other)).toBe(0); // Its old list belongs to the first cut.
  expect(await open(other)).toBe(1);
  const flagged = { ...thread, flagged: thread.changes };
  expect(await open(flagged)).toBe(0);
  expect(await open(flagged)).toBe(edits.length);
  expect(lists.size).toBe(2);
});

it("waits for the engine's first edit list instead of flashing raw saved edits, and falls back only if the read fails", async () => {
  const thread = buildThreads(data).find(t => t.changes.some(c => c.id === "chg_approved_2"))!;
  const raw = threadEditList(thread) as ThreadEdit[];
  expect(raw.length).toBeGreaterThan(1);
  useProjectStore.setState({ current: data, status: "ready" });

  let deliver!: (res: { version: string; edits: ThreadEdit[] }) => void;
  let fail!: (err: Error) => void;
  const read = vi.spyOn(api, "threadEdits")
    .mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }))
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));

  const seen: { count: number; settled: boolean }[] = [];
  function Probe({ t }: { t: Thread }) {
    const { listed, settled } = useThreadEdits(PRJ, t, true);
    seen.push({ count: listed.length, settled });
    return null;
  }

  // While the first engine read is in flight, no raw saved edits flash in the list.
  await act(async () => root.render(<Probe t={thread} />));
  expect(read).toHaveBeenCalledTimes(1);
  expect(seen.every(s => s.count === 0 && !s.settled)).toBe(true);

  // Once the engine returns only the single edit still in the working cut, the list jumps straight from 0 to 1.
  await act(async () => deliver({ version: data.project.head!, edits: [raw[0]!] }));
  expect(seen.at(-1)).toEqual({ count: 1, settled: true });
  expect(seen.map(s => s.count)).not.toContain(raw.length);

  // Fresh mount where the engine read fails: still stays empty while pending, then falls back to the saved list.
  await act(async () => root.unmount());
  root = createRoot(container);
  seen.length = 0;
  await act(async () => root.render(<Probe t={thread} />));
  expect(read).toHaveBeenCalledTimes(2);
  expect(seen.every(s => s.count === 0 && !s.settled)).toBe(true);
  await act(async () => fail(new Error("Engine offline")));
  expect(seen.at(-1)).toEqual({ count: raw.length, settled: true });
});

it("reads a request's edits again after a read that failed, a few times by itself and anew once the connection returns", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const thread = buildThreads(data).find(t => t.changes.some(c => c.id === "chg_approved_2"))!;
  const edits = threadEditList(thread) as ThreadEdit[];
  let reached = true;
  const read = vi.spyOn(api, "threadEdits").mockImplementation(async () => {
    if (!reached) throw new ScarletApiError(503, "device_offline", "That computer isn’t reachable right now.");
    return { version: useProjectStore.getState().current!.project.head!, edits };
  });
  let placed: number | undefined;
  function Probe() {
    placed = useThreadEdits(PRJ, thread).located?.length;
    return null;
  }
  const save = (head: string) => act(async () => { useProjectStore.setState({ current: { ...data, project: { ...data.project, head } } }); });
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const reconnect = () => act(async () => { window.dispatchEvent(new Event("scarlet:reconnected")); });
  useProjectStore.setState({ current: data, status: "ready" });
  await act(async () => root.render(<Probe />));
  expect(placed).toBe(edits.length);

  // The link to another computer drops for a moment as Scarlet saves an edit.
  reached = false;
  await save("ver_4");
  expect(placed).toBeUndefined();
  reached = true;
  await wait(READ_AGAIN_AFTER_MS[0]!);
  expect(placed).toBe(edits.length);

  // Away for longer, the list is asked for a few times and no more, until the connection is back.
  reached = false;
  read.mockClear();
  await save("ver_5");
  for (const ms of [...READ_AGAIN_AFTER_MS, 60_000]) await wait(ms);
  expect(read).toHaveBeenCalledTimes(1 + READ_AGAIN_AFTER_MS.length);
  await reconnect();
  expect(read).toHaveBeenCalledTimes(2 + READ_AGAIN_AFTER_MS.length);
  // The connection can return a moment before the computer behind it answers.
  expect(placed).toBeUndefined();
  reached = true;
  await wait(READ_AGAIN_AFTER_MS[0]!);
  expect(placed).toBe(edits.length);

  // The last of those reads can still be out as the connection returns, and fail after it.
  reached = false;
  await save("ver_6");
  for (const ms of READ_AGAIN_AFTER_MS.slice(0, -1)) await wait(ms);
  let drop!: () => void;
  read.mockImplementationOnce(() => new Promise((_, reject) => { drop = () => reject(new Error("The connection was lost.")); }));
  await wait(READ_AGAIN_AFTER_MS.at(-1)!);
  await reconnect();
  reached = true;
  await act(async () => drop());
  expect(placed).toBeUndefined();
  await wait(READ_AGAIN_AFTER_MS[0]!);
  expect(placed).toBe(edits.length);

  // A list that came in is left alone.
  read.mockClear();
  await reconnect();
  await wait(60_000);
  expect(read).not.toHaveBeenCalled();
});

it("words the request to reject one edit by its time and name", () => {
  expect(rejectInstruction({ time: 62, label: "captions" })).toBe("The editor rejected the edit at 1:02, “captions”. Undo the whole edit and preserve independent edits.");
  expect(rejectInstruction({ label: "captions" })).toMatch(/^The editor rejected “captions”\. /);
  expect(rejectInstruction({})).toMatch(/^The editor rejected this edit\. /);
});

it("labels queued revisions Up next when next in line, Queued otherwise, and Revising…/Rejecting… once active", () => {
  expect(revisionWord(undefined)).toBeUndefined();
  expect(revisionWord({ id: "t1", state: "queued" }, { nextQueuedId: "t1" })).toBe("Up next");
  expect(revisionWord({ id: "t2", state: "queued" }, { nextQueuedId: "t1" })).toBe("Queued");
  expect(revisionWord({ id: "t1", state: "queued" })).toBe("Queued");
  expect(revisionWord({ id: "t1", state: "queued" }, { rejecting: true, nextQueuedId: "t1" })).toBe("Up next");
  expect(revisionWord({ id: "t1", state: "claimed" }, { nextQueuedId: "t1" })).toBe("Revising…");
  expect(revisionWord({ id: "t1", state: "running" })).toBe("Revising…");
  expect(revisionWord({ id: "t1", state: "running" }, { rejecting: true })).toBe("Rejecting…");
  expect(revisionWord({ id: "t1", state: "running" }, { adding: true })).toBe("Adding…");
  expect(revisionWord({ id: "t1", state: "queued" }, { adding: true })).toBe("Queued");
  // What the queue says of it wins while it waits: what it starts after, or that it is starting.
  const queuedWord = (id: string) => id === "t1" ? "After 2:44" : undefined;
  expect(revisionWord({ id: "t1", state: "queued" }, { nextQueuedId: "t1", queuedWord })).toBe("After 2:44");
  expect(revisionWord({ id: "t2", state: "queued" }, { nextQueuedId: "t2", queuedWord })).toBe("Up next");
  expect(revisionWord({ id: "t1", state: "running" }, { queuedWord })).toBe("Revising…");
});

it("says Needs your answer, not Revising…, while the request about a cut or edit waits on the editor's answer", () => {
  expect(revisionWord({ id: "t1", state: "waiting_for_user" })).toBe("Needs your answer");
  // Whatever the request was, it is the editor's turn; answered, Scarlet is on it again.
  expect(revisionWord({ id: "t1", state: "waiting_for_user" }, { rejecting: true, nextQueuedId: "t1" })).toBe("Needs your answer");
  expect(revisionWord({ id: "t1", state: "running" })).toBe("Revising…");
});

it("words the request to add a to-do with what it asks for", () => {
  expect(addInstruction("Add the other boat renders")).toBe("The editor asked you to add what this to-do asks for: “Add the other boat renders”. Make or find it, put it in the video at this spot, and mark the to-do resolved.");
  expect(addInstruction()).toMatch(/^The editor asked you to add what this to-do asks for\. /);
});

it("refreshes edit positions and retries engine rejection on 409 cut_changed instead of spawning an AI task", async () => {
  const thread = buildThreads(data).find(t => t.changes.some(c => c.id === "chg_approved_2"))!;
  const head = data.project.head!;
  const stale = [{ changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.5, end: 3.5 }, at: 2,
    before: { version: "ver_1", removed: { start: 2, end: 3 } } }];
  // Its Before plays on a copy put together for it; the cut goes back from the version it was made on.
  const freshEdit: ThreadEdit = { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.5, end: 3.5 }, at: 4,
    beforeCut: { version: "ver_1_on_latest", removed: { start: 6, end: 7 } }, savedCut: { version: "ver_1", removed: { start: 2, end: 3 } }, previous: [] };
  const rejectEdits = vi.fn()
    .mockRejectedValueOnce(new ScarletApiError(409, "cut_changed", "The video changed. Try again."))
    .mockResolvedValueOnce("ver_after_2");
  const createTask = vi.fn();
  const threadEditsSpy = vi.spyOn(api, "threadEdits").mockResolvedValue({ version: "ver_after_1", edits: [freshEdit] });
  vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
  useProjectStore.setState({ current: data, status: "ready", rejectEdits: rejectEdits as never, createTask: createTask as never });
  const sent: { task?: unknown; version?: string }[] = [];
  await act(async () => root.render(
    <RejectEdit projectId={PRJ} thread={thread} target={{ clipIds: [], changeId: "chg_approved_2", editIndex: 1, label: "captions", time: 2 }}
      edits={stale} editsOn={head} onSent={s => sent.push(s)} />,
  ));
  await click(container.querySelector(".edit-card-reject")!);
  await act(async () => {});
  expect(threadEditsSpy).toHaveBeenCalledWith(PRJ, thread.id);
  expect(rejectEdits).toHaveBeenCalledTimes(2);
  expect(rejectEdits.mock.calls[1]).toEqual([thread.id, "ver_after_1", [{
    changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.5, end: 3.5 }, at: 4,
    before: { version: "ver_1", removed: { start: 2, end: 3 } },
  }]]);
  expect(createTask).not.toHaveBeenCalled();
  expect(sent).toEqual([{ version: "ver_after_2" }]);
});

it.each([
  { version: 1, previous: [{ changeId: "chg_todos", spot: 0 }], revised: {} },
  { version: 2, previous: [{ changeId: "chg_todos", spot: 0 }, { changeId: "chg_added", spot: 0 }], revised: { revised: true } },
])("asks the engine again about version $version of an edit that filled a to-do", async ({ previous, revised }) => {
  const thread = buildThreads(data).find(t => t.changes.some(c => c.id === "chg_approved_2"))!;
  const edit = { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.5, end: 3.5 } };
  const rejectEdits = vi.fn()
    .mockRejectedValueOnce(new ScarletApiError(409, "cut_changed", "The video changed. Try again."))
    .mockResolvedValueOnce("ver_after_2");
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: "ver_after_1", edits: [{ ...edit, previous, priorMarkers: 1 }] });
  vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
  useProjectStore.setState({ current: data, status: "ready", rejectEdits: rejectEdits as never });
  await act(async () => root.render(
    <RejectEdit projectId={PRJ} thread={thread} target={{ clipIds: [], changeId: "chg_approved_2", editIndex: 1, label: "captions", time: 2 }}
      edits={[edit]} editsOn={data.project.head!} onSent={() => {}} />,
  ));
  await click(container.querySelector(".edit-card-reject")!);
  await act(async () => {});
  expect(rejectEdits.mock.calls[1]).toEqual([thread.id, "ver_after_1", [{ ...edit, ...revised }]]);
});

it("reads the lists of every request that made a B-roll section when the video just changed, and has the engine take it out", async () => {
  const [one, two] = ["chg_approved_1", "chg_approved_2"].map(id => buildThreads(data).find(t => t.changes.some(c => c.id === id))!);
  const shot = (changeId: string, start: number) => ({ changeId, spot: 0, label: changeId, range: { start, end: start + 4 } });
  const lists = (version: string, later: number) => ({
    [one!.id]: { version, edits: [{ ...shot("chg_approved_1", 10 + later), previous: [] }] }, [two!.id]: { version, edits: [{ ...shot("chg_approved_2", 14 + later), previous: [] }] } });
  const rejectEdits = vi.fn()
    .mockRejectedValueOnce(new ScarletApiError(409, "cut_changed", "The video changed. Try again."))
    .mockResolvedValueOnce("ver_after_3");
  const createTask = vi.fn();
  // An older engine reads the two lists one by one, and the video changed again in between.
  const reads = [lists("ver_after_1", 1)[one!.id]!, lists("ver_after_2", 2)[two!.id]!];
  const read = vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, id) => reads.shift() ?? lists("ver_after_2", 2)[id]!);
  vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
  useProjectStore.setState({ current: data, status: "ready", rejectEdits: rejectEdits as never, createTask: createTask as never });
  const sent: { task?: unknown; version?: string }[] = [];
  await act(async () => root.render(
    <RejectEdit projectId={PRJ} thread={two!} target={{ clipIds: [], changeId: "chg_approved_2", editIndex: 0, label: "City B-roll", time: 10 }}
      edits={[shot("chg_approved_1", 10), shot("chg_approved_2", 14)]} editsOn={data.project.head!} editsFrom={[one!.id, two!.id]} onSent={s => sent.push(s)} />,
  ));
  await click(container.querySelector(".edit-card-reject")!);
  await act(async () => {});
  expect(read.mock.calls.map(([, id]) => id)).toEqual([one!.id, two!.id, one!.id, two!.id]);
  expect(rejectEdits.mock.calls.slice(1)).toEqual([[two!.id, "ver_after_2", [shot("chg_approved_1", 12), shot("chg_approved_2", 16)]]]);
  expect(createTask).not.toHaveBeenCalled();
  expect(sent).toEqual([{ version: "ver_after_3" }]);
});
