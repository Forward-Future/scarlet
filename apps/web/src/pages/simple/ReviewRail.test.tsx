// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ThreadEdit } from "@scarlet/shared";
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
it("lists every safe edit as a row of its own, each at its own time, and the heading counts the rows", async () => {
  const store = new RailStore();
  report(store);
  await show(store);
  const rows = [...container.querySelectorAll<HTMLButtonElement>('.review-low-body[aria-label="Safe edits"] ol > li > button')];
  expect(rows.map(r => [r.querySelector(".simple-pass-time")?.textContent, r.querySelector(".simple-pass-words")?.textContent]))
    .toEqual([["0:10", "Haiku title"], ["0:30", "Sonnet title"], ["0:50", "Hydrogen title"]]);
  expect(container.querySelector(".review-tier-label")?.textContent).toBe("Safe edits (3)");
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
