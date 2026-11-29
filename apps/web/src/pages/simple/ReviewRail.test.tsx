// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ThreadEdit } from "@scarlet/shared";
import { api } from "../../lib/client";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { RailStore, type RailRow } from "./railStore";
import { ReviewRail } from "./ReviewRail";

const oldProject = useProjectStore.getState();
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const current: ProjectData = { id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, notes: [], changes: db.changes,
    tasks: [], taskEvents: {}, renders: [], versions: db.versions[PRJ]! };
  useProjectStore.setState({ current });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  useProjectStore.setState(oldProject, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function graphic(spot: number, at: number, label: string, over: Partial<RailRow> = {}): RailRow {
  const edit: Omit<ThreadEdit, "at"> = { changeId: "chg", spot, label, range: { start: at, end: at + 3 }, previous: [], kind: "graphic" };
  return {
    key: `chg/${spot}`, threadId: "t1", threadOrder: 0, at, displayAt: at, place: "optional", label, rawLabel: label, editKind: "graphic", stretch: edit.range,
    combinable: true, value: "Graphic", needs: false, asks: false, isAskingCurrent: false, pending: false, busy: false, revised: false, decided: false,
    rejected: false, skipped: false, countsAsNeed: false, hasNeedNest: false, on: false, version: 0, logControl: "open-edit", logLabel: "Edit",
    members: [{ threadId: "t1", edit, canUnkeep: false }], nests: [], open: vi.fn(), ...over,
  };
}
const titles = ["Haiku title", "Sonnet title", "Hydrogen title"];
const report = (store: RailStore, open?: number) => store.report("t1", {
  you: 0, optional: 3, working: 0, done: 0, threadOrder: 0, listLoaded: true,
  rows: titles.map((label, i) => graphic(i, 10 + i * 20, label, { on: i === open })),
});
const show = (store: RailStore) => act(async () => root.render(<ReviewRail projectId={PRJ} store={store} open={{ working: false, done: false, low: true }} onOpen={() => {}} />));
const groupName = () => container.querySelector('.review-low-body[aria-label="Safe edits"] .simple-pass-words')?.textContent;
/** Lets the request's wait pass, and its answer or failure land. */
const settle = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

it("asks again for a group's title after the request for it failed, once the column next changes, and not before", async () => {
  const summarize = vi.spyOn(api, "summarizeBatches")
    .mockRejectedValueOnce(new Error("The engine is restarting."))
    .mockImplementation(async (_projectId, body) => ({ summaries: Object.fromEntries(body.batches.map(b => [b.key, "3 model title cards"])), pending: [] }));
  const store = new RailStore();
  report(store);
  await show(store);
  expect(groupName()).toBe("3 graphics: Haiku title, Sonnet title, Hydrogen title");
  await settle(200);
  expect(summarize).toHaveBeenCalledTimes(1);
  // It failed: the group keeps the name it had. Nothing asks again by itself, however long it waits or however often
  // the column is drawn again as it is.
  await settle(10_000);
  await show(store);
  await settle(10_000);
  expect(summarize).toHaveBeenCalledTimes(1);
  expect(groupName()).toBe("3 graphics: Haiku title, Sonnet title, Hydrogen title");
  // The column changes (the editor opens one of the group's edits): the title is asked for again, and this time it comes.
  await act(async () => { report(store, 1); });
  await settle(200);
  expect(summarize).toHaveBeenCalledTimes(2);
  expect(summarize.mock.calls[1]![1].batches.map(b => b.key)).toEqual(summarize.mock.calls[0]![1].batches.map(b => b.key));
  expect(groupName()).toBe("3 model title cards");
  store.dispose();
});

it("asks once more for each change of the column while the request keeps failing, never in a loop of its own", async () => {
  const summarize = vi.spyOn(api, "summarizeBatches").mockRejectedValue(new Error("Offline."));
  const store = new RailStore();
  report(store);
  await show(store);
  await settle(200);
  expect(summarize).toHaveBeenCalledTimes(1);
  await act(async () => { report(store, 0); });
  await settle(60_000);
  expect(summarize).toHaveBeenCalledTimes(2);
  await act(async () => { report(store, 2); });
  await settle(60_000);
  expect(summarize).toHaveBeenCalledTimes(3);
  store.dispose();
});

it("ends a group's words with how many edits it holds when its name doesn't begin with the count", async () => {
  vi.spyOn(api, "summarizeBatches").mockImplementation(async (_projectId, body) =>
    ({ summaries: Object.fromEntries(body.batches.map(b => [b.key, "Model title cards"])), pending: [] }));
  const store = new RailStore();
  report(store);
  await show(store);
  const count = () => container.querySelector('.review-low-body[aria-label="Safe edits"] .simple-pass-more.is-count')?.textContent;
  // Its fallback name leads with the count, so nothing repeats it.
  expect(groupName()).toBe("3 graphics: Haiku title, Sonnet title, Hydrogen title");
  expect(count()).toBeUndefined();
  await settle(200);
  expect(groupName()).toBe("Model title cards");
  expect(count()).toBe("3 edits");
  store.dispose();
});

it("says what the empty column is for, and draws no arrow on a section with nothing in it", async () => {
  const store = new RailStore();
  await show(store);
  expect(container.querySelector(".simple-review-empty")?.textContent).toBe("Edits Scarlet makes show up here.");
  const sections = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")];
  expect(sections.map(b => b.textContent)).toEqual(["Working0", "Done0"]);
  expect(sections.every(b => !b.querySelector("svg"))).toBe(true);
  store.dispose();
});
