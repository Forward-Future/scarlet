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

it("shows Stop all and per-row Stop/Remove controls in an expanded Working section with timestamps and handed-off model labels", async () => {
  const store = new RailStore();
  const onStopWorking = vi.fn();
  store.report("t1", {
    you: 0, optional: 0, working: 3, done: 0, threadOrder: 0, listLoaded: true,
    rows: [
      graphic(0, 80, "Online payment checkout", {
        place: "working", pending: true, busy: true, word: "Adding…", workingStatus: "Adding…",
        workingTaskIds: ["task_0"], workingRunId: "task_0", isCardAction: true, tipDetail: "Looking through your edits",
      }),
      graphic(1, 343, "A plain message and its scrambled text", {
        place: "working", pending: true, busy: true, word: "Adding…", workingStatus: "Opus 5.5",
        workingTaskIds: ["task_1"], workingRunId: "task_1", isCardAction: true,
      }),
      graphic(2, 661, "Public key exchange diagram", {
        place: "working", pending: true, busy: false, word: "Up next", workingStatus: "Up next",
        workingTaskIds: ["task_2"], workingRunId: "task_2", isCardAction: true,
      }),
    ],
  });
  await act(async () => root.render(<ReviewRail projectId={PRJ} store={store} open={{ working: true, done: false, low: false }} onOpen={() => {}} onStopWorking={onStopWorking} />));

  const stopAll = container.querySelector<HTMLButtonElement>(".review-sec-stop")!;
  expect(stopAll?.textContent).toBe("Stop all");
  const rows = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Working"] ol > li')];
  expect(rows.map(li => [
    li.dataset.run,
    li.querySelector(".simple-pass-time")?.textContent,
    li.querySelector(".simple-pass-words")?.textContent,
    li.querySelector(".simple-edit-check")?.textContent,
    !!li.querySelector(".review-work-spin"),
    li.querySelector(".simple-stop")?.textContent,
  ])).toEqual([
    ["task_0", "1:20", "Online payment checkout", "Adding…", true, "Stop"],
    ["task_1", "5:43", "A plain message and its scrambled text", "Opus 5.5", true, "Stop"],
    ["task_2", "11:01", "Public key exchange diagram", "Up next", false, "Remove"],
  ]);
  expect(rows[0]!.querySelector("button.simple-edit")?.getAttribute("data-row-detail")).toBe("Looking through your edits");

  await act(async () => rows[0]!.querySelector<HTMLButtonElement>(".simple-stop")!.click());
  expect(onStopWorking).toHaveBeenLastCalledWith(["task_0"], false);
  await act(async () => rows[2]!.querySelector<HTMLButtonElement>(".simple-stop")!.click());
  expect(onStopWorking).toHaveBeenLastCalledWith(["task_2"], true);
  await act(async () => stopAll.click());
  expect(onStopWorking).toHaveBeenLastCalledWith(["task_0", "task_1", "task_2"], false);
  store.dispose();
});

it("keeps Working timestamps and trailing status visible and places Stop/Remove in the trailing subgrid column so it cannot overlap the title", async () => {
  const { readFileSync } = await import("node:fs");
  const simpleCss = readFileSync(`${import.meta.dirname}/../../simple.css`, "utf8");
  const betaCss = readFileSync(`${import.meta.dirname}/beta/beta.css`, "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = `:root { --color-fg: rgb(241, 241, 241); --color-muted: rgb(178, 178, 178); --color-dim: rgb(146, 146, 146); --color-warn: rgb(237, 194, 133); --color-line: rgb(50, 50, 50); --color-raised: rgb(36, 36, 36); }\n${simpleCss}\n${betaCss}`;
  document.head.appendChild(styleEl);

  const store = new RailStore();
  try {
    store.report("t1", {
      you: 0, optional: 0, working: 2, done: 0, threadOrder: 0, listLoaded: true,
      rows: [
        graphic(0, 80, "Marked where to drop in browser lock icon", {
          place: "working", pending: true, busy: true, word: "Adding…", workingStatus: "Adding…",
          workingTaskIds: ["task_0"], workingRunId: "task_0", isCardAction: true,
        }),
        graphic(1, 661, "Public key exchange diagram with a very long title", {
          place: "working", pending: true, busy: false, word: "Up next", workingStatus: "Up next",
          workingTaskIds: ["task_1"], workingRunId: "task_1", isCardAction: true,
        }),
      ],
    });
    await act(async () => root.render(
      <div data-new-layout="">
        <ReviewRail projectId={PRJ} store={store} open={{ working: true, done: false, low: false }} onOpen={() => {}} onStopWorking={() => {}} />
      </div>,
    ));

    const rows = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Working"] ol > li')];
    expect(rows).toHaveLength(2);

    const busyRow = rows[0]!;
    const busyBtn = busyRow.querySelector<HTMLButtonElement>("button.simple-edit")!;
    const busyTime = busyRow.querySelector<HTMLElement>(".edit-row-time")!;
    const busyCheck = busyRow.querySelector<HTMLElement>(".simple-edit-check")!;
    const busyStop = busyRow.querySelector<HTMLElement>(".simple-row-stop")!;

    // Working overrides the inline-revision spinner rule: timestamp stays visible and trailing status displays beside its compact spinner.
    expect(getComputedStyle(busyTime).color).toBe("rgb(146, 146, 146)");
    expect(getComputedStyle(busyCheck).display).toBe("inline-flex");
    expect(busyCheck.classList.contains("working-text")).toBe(false);
    expect(busyCheck.querySelector(".working-text")?.textContent).toBe("Adding…");
    // Guard against `:is(:has(...), [data-working="busy"])` out-ranking `.review-sec-body[aria-label="Working"]` in real browsers
    // (CSS Selectors Level 4 gives `:is()` the max specificity of its branches, whereas happy-dom does not).
    expect(betaCss).not.toMatch(/>\s*li:is\([^;\n]*\[data-working="busy"\]\)[^;\n]*>\s*button\s*>\s*:is\([^;\n]*\.simple-edit-check/);
    expect(betaCss).not.toMatch(/>\s*li:is\([^;\n]*\[data-working="busy"\][^;\n]*\)\s*>\s*button\s+:is\(\.simple-pass-time,\s*\.edit-row-time\)/);

    // Stop / Remove share the trailing subgrid track on row 1 instead of floating absolutely over the title text.
    expect(getComputedStyle(busyBtn).gridRow).toMatch(/^1\b/);
    expect(getComputedStyle(busyStop).position).not.toBe("absolute");
    expect(getComputedStyle(busyStop).gridColumn).toBe("-2 / -1");
    expect(getComputedStyle(busyStop).gridRow).toMatch(/^1\b/);

    const queuedStop = rows[1]!.querySelector<HTMLElement>(".simple-row-stop")!;
    expect(getComputedStyle(queuedStop).position).not.toBe("absolute");
    expect(getComputedStyle(queuedStop).gridColumn).toBe("-2 / -1");
    expect(getComputedStyle(queuedStop).gridRow).toMatch(/^1\b/);
  } finally {
    store.dispose();
    styleEl.remove();
  }
});

it("always renders a spinning indicator on busy Working rows, survives reduced-motion and nested subunits, and stops hidden ::after animations", async () => {
  const { readFileSync } = await import("node:fs");
  const simpleCss = readFileSync(`${import.meta.dirname}/../../simple.css`, "utf8");
  const betaCss = readFileSync(`${import.meta.dirname}/beta/beta.css`, "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = `${simpleCss}\n${betaCss}`;
  document.head.appendChild(styleEl);

  const store = new RailStore();
  try {
    store.report("t1", {
      you: 0, optional: 0, working: 3, done: 0, threadOrder: 0, listLoaded: true,
      rows: [
        graphic(0, 80, "Value-only busy row", {
          place: "working", pending: true, busy: true, word: undefined, workingStatus: undefined, value: "Graphic",
          workingTaskIds: ["task_0"], workingRunId: "task_0",
        }),
        graphic(1, 140, "Bare busy row", {
          place: "working", pending: true, busy: true, word: undefined, workingStatus: undefined, value: undefined,
          workingTaskIds: ["task_1"], workingRunId: "task_1",
        }),
        graphic(2, 200, "Nested busy row", {
          place: "working", pending: true, busy: true, word: "Revising…", workingStatus: "Revising…",
          workingTaskIds: ["task_2"], workingRunId: "task_2",
          nests: [{
            key: "chg/2",
            node: <div key="nest" className="subunit">
              <div className="subunit-msg"><p>Fix it</p></div>
              <div className="req" data-state="working"><div className="req-row req-now"><span className="req-mark" data-state="working" /></div></div>
            </div>,
          }],
        }),
      ],
    });
    await act(async () => root.render(
      <div data-new-layout="">
        <ReviewRail projectId={PRJ} store={store} open={{ working: true, done: false, low: false }} onOpen={() => {}} onStopWorking={() => {}} />
      </div>,
    ));

    const rows = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Working"] ol > li')];
    expect(rows).toHaveLength(3);
    // Every busy Working row renders .review-work-spin even without a statusWord or value.
    expect(rows.map(li => !!li.querySelector(".review-work-spin"))).toEqual([true, true, true]);
    expect(rows[0]!.querySelector(".simple-edit-value .working-text")?.textContent).toBe("Graphic");
    expect(rows[1]!.querySelector(".simple-edit-check .review-work-spin")).not.toBeNull();

    // Nested subunit does not stretch the title across column 3 or expose a duplicate subunit-msg Stop overlay.
    const nestedRow = rows[2]!;
    const nestedLabel = nestedRow.querySelector<HTMLElement>(".simple-pass-label")!;
    const nestedSubMsg = nestedRow.querySelector<HTMLElement>(".subunit-msg")!;
    expect(getComputedStyle(nestedLabel).gridColumn).not.toBe("2 / -1");
    expect(getComputedStyle(nestedSubMsg).display).toBe("none");

    // Spinner keyframes define explicit start/end angles, .review-work-spin is blockified with reduced-motion !important,
    // and Working rows disable the hidden ::after spinner animation so WebKit doesn't run a ghost animation.
    expect(simpleCss).toMatch(/@keyframes req-mark-turn\s*\{\s*from\s*\{\s*transform:\s*rotate\(0deg\);\s*\}\s*to\s*\{\s*transform:\s*rotate\(360deg\);\s*\}\s*\}/);
    expect(betaCss).toMatch(/\[data-new-layout\]\s+\.review-work-spin\s*\{[^}]*display:\s*inline-block;/);
    expect(betaCss).toMatch(/\[data-new-layout\]\s+\.review-sec-body\[aria-label="Working"\][^\n{]*::after\s*\{\s*content:\s*none;\s*animation:\s*none !important;/);
    const reducedBlocks = [...betaCss.matchAll(/@media \(prefers-reduced-motion: reduce\) \{((?:[^{}]|\{[^{}]*\})*)\}/g)].map(m => m[1]!).join("\n");
    expect(reducedBlocks).toMatch(/\[data-new-layout\]\s+\.review-work-spin\s*\{\s*animation:\s*media-link-breathe 2\.4s ease-in-out infinite !important;\s*\}/);
  } finally {
    store.dispose();
    styleEl.remove();
  }
});

it("spotlights matching thread rows and dims unrelated rows when spotlightThreadId is set", async () => {
  const { readFileSync } = await import("node:fs");
  const betaCss = readFileSync(`${import.meta.dirname}/beta/beta.css`, "utf8");
  const store = new RailStore();
  try {
    store.report("t1", {
      you: 0, optional: 2, working: 0, done: 0, threadOrder: 0, listLoaded: true,
      rows: [
        graphic(0, 12, "Move segue", { threadId: "t1", threadOrder: 0 }),
        graphic(1, 48, "Trim intro", { threadId: "t1", threadOrder: 0 }),
      ],
    });
    store.report("t2", {
      you: 0, optional: 1, working: 0, done: 0, threadOrder: 1, listLoaded: true,
      rows: [
        graphic(2, 24, "Swap B-roll", { threadId: "t2", threadOrder: 1 }),
      ],
    });
    await act(async () => root.render(
      <div data-new-layout="">
        <ReviewRail projectId={PRJ} store={store} open={{ working: false, done: false, low: true }} onOpen={() => {}} spotlightThreadId="t1" />
      </div>,
    ));

    const items = [...container.querySelectorAll<HTMLLIElement>('.review-low-body[aria-label="Safe edits"] ol > li')];
    expect(items.map(li => [li.querySelector(".simple-pass-words")?.textContent, li.dataset.spotlight])).toEqual([
      ["Swap B-roll", "dim"],
      ["Move segue", "match"],
      ["Trim intro", "match"],
    ]);

    // Clearing spotlight removes data-spotlight attributes from every row.
    await act(async () => root.render(
      <div data-new-layout="">
        <ReviewRail projectId={PRJ} store={store} open={{ working: false, done: false, low: true }} onOpen={() => {}} />
      </div>,
    ));
    expect([...container.querySelectorAll<HTMLLIElement>("li[data-spotlight]")]).toHaveLength(0);

    // beta.css defines spotlight dimming and brightens matched Safe edit rows above .review-low-body muting.
    expect(betaCss).toMatch(/li\[data-spotlight="dim"\]\s*\{\s*opacity:/);
    expect(betaCss).toMatch(/\.review-low-body\s+:is\(\.simple-pass-list,\s*\.simple-edits\)\s*>\s*li\[data-spotlight="match"\]:not\(\[data-lingering\]\)\s*>\s*button/);
  } finally {
    store.dispose();
  }
});

it("draws a faint line in Safe edits where the next request's edits start, since each request's times start again", async () => {
  const store = new RailStore();
  try {
    store.report("t1", {
      you: 0, optional: 2, working: 0, done: 0, threadOrder: 0, listLoaded: true,
      rows: [graphic(0, 107, "Cut false start 'and why'"), graphic(1, 113, "Cut 14-second pause")],
    });
    store.report("t2", {
      you: 0, optional: 1, working: 0, done: 0, threadOrder: 1, listLoaded: true,
      rows: [graphic(2, 119.6, "Cut the repeated false start", { threadId: "t2", threadOrder: 1 })],
    });
    store.report("t3", {
      you: 0, optional: 2, working: 0, done: 0, threadOrder: 2, listLoaded: true,
      rows: [graphic(3, 0, "Reduce mic noise", { threadId: "t3", threadOrder: 2 }), graphic(4, 973, "Punch-ins in closing", { threadId: "t3", threadOrder: 2 })],
    });
    await show(store);
    const items = [...container.querySelectorAll<HTMLLIElement>('.review-low-body[aria-label="Safe edits"] ol > li')];
    expect(items.map(li => [li.querySelector(".simple-pass-time")?.textContent, li.hasAttribute("data-request-start")])).toEqual([
      ["0:00", false], ["16:13", false],
      ["1:59", true],
      ["1:47", true], ["1:53", false],
    ]);
    // Only Safe edits goes by request: the other lists go by time and draw no such line.
    expect(container.querySelectorAll(".review-rail-list > :not(.review-low-body) li[data-request-start]")).toHaveLength(0);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(`${import.meta.dirname}/beta/beta.css`, "utf8"))
      .toMatch(/\.review-low-body :is\(\.simple-pass-list, \.simple-edits\) > li\[data-request-start\] \{[^}]*border-top: 1px solid var\(--color-seam\)/);
  } finally {
    store.dispose();
  }
});
