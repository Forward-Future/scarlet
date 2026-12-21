// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScarletApiError } from "@scarlet/shared";
import { QueueInChat, queueRuns, runTag, useRewordingHold, type QueuedRequest } from "./QueueInChat";
import { TimestampClockContext } from "../ui/Linked";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const items: QueuedRequest[] = [
  { id: "q1", text: "Tighten the intro" },
  { id: "q2", text: "Add captions", target: "Revising the cut at 2:05" },
  { id: "q3", text: "Check the levels", fixed: true },
];
type Props = Parameters<typeof QueueInChat>[0];
const show = (props: Partial<Props> = {}) =>
  act(async () => root.render(<QueueInChat items={items} onRemove={() => {}} {...props} />));
const labelled = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
const markers = () => [...container.querySelectorAll(".queue-next")].map(m => m.textContent);

it("shows nothing with an empty queue and nothing to resume", async () => {
  await show({ items: [] });
  expect(container.innerHTML).toBe("");
});

it("lists each queued request with Up next for the first and Queued for the rest", async () => {
  await show({ hint: "Runs in order" });
  const group = container.querySelector('[role="group"]')!;
  expect(group.getAttribute("aria-label")).toBe("Queued requests");
  expect(group.getAttribute("title")).toBe("Runs in order");
  expect([...container.querySelectorAll(".queue-text")].map(t => t.textContent)).toEqual(["Tighten the intro", "Add captions", "Check the levels"]);
  expect(container.querySelector(".queue-target")?.textContent).toBe("Revising the cut at 2:05");
  expect(markers()).toEqual(["Up next", "Queued", "Queued"]);
  // Without onStart or onReword there is only the × on each.
  expect(container.querySelectorAll(".queue-start, .queue-reword")).toHaveLength(0);
  expect(container.querySelectorAll(".queue-remove")).toHaveLength(3);
  expect(container.querySelector(".queue-footer")).toBeNull();
});

it("makes what the first request waits for a press when there is somewhere to go", async () => {
  const onWaits = vi.fn();
  await show({ waits: "Answer Scarlet first", onWaits });
  expect(markers()).toEqual(["Answer Scarlet first", "Queued", "Queued"]);
  const go = container.querySelector<HTMLButtonElement>("button.queue-next.is-waiting")!;
  expect(go.title).toBe("Answer Scarlet’s question");
  await act(async () => go.click());
  expect(onWaits).toHaveBeenCalledTimes(1);
  // With nowhere to go, as for the calls of a pass, the words stay words.
  await show({ waits: "Waits for your calls" });
  expect(container.querySelector("button.queue-next")).toBeNull();
  expect(container.querySelector("span.queue-next.is-waiting")?.textContent).toBe("Waits for your calls");
});

it("says in amber what the first request waits for, and starts it early with the play mark", async () => {
  const onStart = vi.fn();
  await show({ waits: "Waits for your calls", onStart });
  expect(markers()).toEqual(["Waits for your calls", "Queued", "Queued"]);
  expect(container.querySelector(".queue-next.is-waiting")?.textContent).toBe("Waits for your calls");
  // Only the first has the play mark.
  expect(container.querySelectorAll(".queue-start")).toHaveLength(1);
  const start = labelled("Start now: Tighten the intro")!;
  expect(start.title).toBe("Start now, before your calls");
  await act(async () => start.click());
  expect(onStart).toHaveBeenCalledWith("q1");
});

it("hands a request's words to the box from its pencil or its words, but never a request Scarlet made", async () => {
  const onReword = vi.fn();
  const onRemove = vi.fn();
  await show({ onReword, onRemove });
  expect(labelled("Reword: Check the levels")).toBeNull();
  const fixedText = [...container.querySelectorAll<HTMLElement>(".queue-text")][2]!;
  expect(fixedText.classList.contains("is-rewordable")).toBe(false);
  await act(async () => fixedText.click());
  expect(onReword).not.toHaveBeenCalled();

  await act(async () => labelled("Reword: Add captions")!.click());
  expect(onReword).toHaveBeenLastCalledWith("q2");
  const words = container.querySelector<HTMLElement>(".queue-text.is-rewordable")!;
  await act(async () => words.click());
  expect(onReword).toHaveBeenLastCalledWith("q1");

  await act(async () => labelled("Remove from the queue: Check the levels")!.click());
  expect(onRemove).toHaveBeenCalledWith("q3");
});

it("marks the request being reworded, scrolls it into view, and hides its play mark", async () => {
  const onReword = vi.fn();
  const scroll = vi.fn();
  HTMLElement.prototype.scrollIntoView = scroll;
  try {
    await show({ onReword, onStart: () => {}, rewording: "q1" });
    const row = container.querySelector(".queue-row.is-rewording")!;
    expect(row.textContent).toContain("Tighten the intro");
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
    expect(labelled("Start now: Tighten the intro")).toBeNull();
    const pencil = labelled("Reword: Tighten the intro")!;
    expect(pencil.getAttribute("aria-pressed")).toBe("true");
    expect(pencil.title).toBe("Leave as it was (Esc)");
    // Its words aren't a button while they're in the box.
    const words = row.querySelector<HTMLElement>(".queue-text")!;
    expect(words.classList.contains("is-rewordable")).toBe(false);
    await act(async () => words.click());
    expect(onReword).not.toHaveBeenCalled();
    expect(labelled("Reword: Add captions")!.title).toBe("Reword");
  } finally {
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  }
});

it("says Editing paused with no stand markers while paused, without a Resume to press", async () => {
  await show({ paused: true });
  expect(markers()).toEqual([]);
  expect(container.querySelector(".queue-paused")?.textContent).toBe("Editing paused");
  expect(container.querySelector(".queue-editing-action")).toBeNull();
});

it("offers Resume with an empty queue, and ignores presses while one is still resuming", async () => {
  let finish!: () => void;
  const onContinue = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  await show({ items: [], onContinue });
  expect(container.querySelector('[role="group"]')!.getAttribute("aria-label")).toBe("Project editing");
  const resume = container.querySelector<HTMLButtonElement>(".queue-editing-action")!;
  expect(resume.textContent).toBe("Resume");
  expect(resume.getAttribute("aria-disabled")).toBeNull();
  await act(async () => resume.click());
  expect(resume.getAttribute("aria-disabled")).toBe("true");
  await act(async () => resume.click());
  expect(onContinue).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  expect(resume.getAttribute("aria-disabled")).toBeNull();
  await act(async () => resume.click());
  expect(onContinue).toHaveBeenCalledTimes(2);
});

function Holder({ id, hold, onLost, away }: { id?: string; hold: (id: string, on: boolean) => Promise<void>; onLost: () => void; away?: boolean }) {
  useRewordingHold(id, hold, onLost, away);
  return null;
}
const holdWith = (props: Parameters<typeof Holder>[0]) => act(async () => root.render(<Holder {...props} />));

it("holds a request while its words change, renews the hold, and lets it go after", async () => {
  vi.useFakeTimers();
  const hold = vi.fn(async () => {});
  const onLost = vi.fn();
  await holdWith({ hold, onLost });
  expect(hold).not.toHaveBeenCalled();
  await holdWith({ id: "q1", hold, onLost });
  expect(hold.mock.calls).toEqual([["q1", true]]);
  await act(async () => vi.advanceTimersByTime(30_000));
  expect(hold.mock.calls).toEqual([["q1", true], ["q1", true]]);
  await holdWith({ hold, onLost });
  expect(hold.mock.calls.at(-1)).toEqual(["q1", false]);
  // Nothing renews it once let go.
  const calls = hold.mock.calls.length;
  await act(async () => vi.advanceTimersByTime(60_000));
  expect(hold).toHaveBeenCalledTimes(calls);
  expect(onLost).not.toHaveBeenCalled();
});

it("holds a request for five minutes once its words are out of sight, and again when they are back", async () => {
  vi.useFakeTimers();
  const hold = vi.fn(async (_id: string, _on: boolean) => {});
  const onLost = vi.fn();
  await holdWith({ id: "q1", hold, onLost });
  // Leaving them doesn't let go of it, not even for a moment.
  await holdWith({ id: "q1", hold, onLost, away: true });
  expect(hold.mock.calls).toEqual([["q1", true]]);
  await act(async () => vi.advanceTimersByTime(299_000));
  expect(hold.mock.calls.filter(([, on]) => !on)).toEqual([]);
  await act(async () => vi.advanceTimersByTime(1_000));
  expect(hold).toHaveBeenLastCalledWith("q1", false);
  const calls = hold.mock.calls.length;
  await act(async () => vi.advanceTimersByTime(300_000));
  expect(hold).toHaveBeenCalledTimes(calls);
  await holdWith({ id: "q1", hold, onLost });
  expect(hold).toHaveBeenLastCalledWith("q1", true);
  // Words out of sight for another request get five minutes of their own.
  await holdWith({ id: "q2", hold, onLost, away: true });
  expect(hold.mock.calls.slice(-2)).toEqual([["q1", false], ["q2", true]]);
  expect(onLost).not.toHaveBeenCalled();
});

it("gives up the words when Scarlet began the request first", async () => {
  const hold = vi.fn(async () => { throw new ScarletApiError(409, "already_started", "Already started"); });
  const onLost = vi.fn();
  await holdWith({ id: "q1", hold, onLost });
  expect(onLost).toHaveBeenCalledTimes(1);
  // A request never held isn't let go.
  await holdWith({ hold, onLost });
  expect(hold.mock.calls).toEqual([["q1", true]]);
});

it("asks again shortly when a hold fails for another reason", async () => {
  vi.useFakeTimers();
  const hold = vi.fn<(id: string, on: boolean) => Promise<void>>()
    .mockRejectedValueOnce(new Error("engine restarting"))
    .mockResolvedValue(undefined);
  const onLost = vi.fn();
  await holdWith({ id: "q1", hold, onLost });
  expect(hold).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTime(3_000));
  expect(hold).toHaveBeenCalledTimes(2);
  expect(onLost).not.toHaveBeenCalled();
});

it("lets go at once of a hold that lands after the words closed", async () => {
  let land!: () => void;
  const hold = vi.fn((_id: string, on: boolean) => on ? new Promise<void>(resolve => { land = resolve; }) : Promise.reject(new Error("gone")));
  const onLost = vi.fn();
  await holdWith({ id: "q1", hold, onLost });
  await holdWith({ hold, onLost });
  // Not held yet, so nothing to release on close.
  expect(hold.mock.calls).toEqual([["q1", true]]);
  await act(async () => land());
  expect(hold.mock.calls).toEqual([["q1", true], ["q1", false]]);
});

it("ignores a failed hold that comes back after the words moved on", async () => {
  let fail!: (e: unknown) => void;
  const hold = vi.fn((id: string, on: boolean) => id === "q1" && on ? new Promise<void>((_, reject) => { fail = reject; }) : Promise.resolve());
  const onLost = vi.fn();
  await holdWith({ id: "q1", hold, onLost });
  await holdWith({ id: "q2", hold, onLost });
  await act(async () => fail(new ScarletApiError(409, "already_started", "Already started")));
  expect(onLost).not.toHaveBeenCalled();
});

it("uses the latest hold and onLost passed in without asking again", async () => {
  const first = vi.fn(async () => {});
  const second = vi.fn(async () => {});
  function Changing() {
    const [n, setN] = useState(0);
    useRewordingHold("q1", n ? second : first, () => {});
    return <button type="button" onClick={() => setN(1)}>swap</button>;
  }
  await act(async () => root.render(<Changing />));
  await act(async () => container.querySelector("button")!.click());
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).not.toHaveBeenCalled();
  await act(async () => root.render(<></>));
  expect(second).toHaveBeenCalledWith("q1", false);
});

const add = (id: string, time: string): QueuedRequest => ({ id, text: "Add it", target: `Edit at ${time}` });
const adds = ["8:53", "9:26", "11:12", "13:56", "14:06"].map((time, i) => add(`a${i}`, time));

it("gathers the same request asked in a row about different spots into one run", () => {
  const queue = [{ id: "m", text: "Add music" }, ...adds, { id: "z", text: "Tighten the end" }];
  expect(queueRuns(queue).map(r => r.run.map(i => i.id))).toEqual([["m"], adds.map(a => a.id), ["z"]]);
  expect(queueRuns(queue)[1]!.index).toBe(1);
});

it("keeps apart requests without a spot, with other words, the first when asked, and the one being reworded", () => {
  expect(queueRuns([{ id: "x", text: "Add it" }, { id: "y", text: "Add it" }]).length).toBe(2);
  expect(queueRuns([add("a", "0:01"), { ...add("b", "0:02"), text: "Cut it" }]).length).toBe(2);
  expect(queueRuns(adds, { keepFirst: true }).map(r => r.run.length)).toEqual([1, 4]);
  expect(queueRuns(adds, { apart: "a2" }).map(r => r.run.length)).toEqual([2, 1, 2]);
});

it("tags a run by its first spots' times and counts the rest", () => {
  expect(runTag(["Edit at 8:53", "Edit at 9:26"])).toBe("Edit at 8:53, 9:26");
  expect(runTag(adds.map(a => a.target!))).toBe("Edit at 8:53, 9:26 +3");
  expect(runTag(["Edit at 8:53", "Cut at 9:26", "Edit at 9:30"])).toBe("Edit at 8:53 +2");
});

it("shows a run as one bubble that opens to each request, and its × takes them all out", async () => {
  const onRemove = vi.fn();
  await show({ items: [{ id: "m", text: "Add music" }, ...adds], onRemove });
  expect(container.querySelectorAll(".queue-bubble").length).toBe(2);
  const open = container.querySelector<HTMLButtonElement>(".queue-batch-open")!;
  expect(open.textContent).toBe("Edit at 8:53, 9:26 +3");
  // Its tag sits in the bubble's one line of words, as a single request's does, never a box on a line of its own.
  const shape = (bubble: Element) => [bubble.tagName, ...[...bubble.children].map(c => c.className), ...[...bubble.querySelector(".queue-bubble-text")!.children].map(c => c.classList[0])];
  const [single, run] = [...container.querySelectorAll(".queue-bubble")];
  expect(shape(run!)).toEqual(["DIV", "queue-bubble-text", "queue-target", "queue-text"]);
  expect(shape(single!).slice(0, 2)).toEqual(shape(run!).slice(0, 2));
  await act(async () => open.click());
  expect(container.querySelectorAll(".queue-bubble").length).toBe(6);
  await act(async () => container.querySelector<HTMLButtonElement>(".queue-batch-close")!.click());
  expect(container.querySelectorAll(".queue-bubble").length).toBe(2);
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label^="Remove all 5"]')!.click());
  expect(onRemove.mock.calls.map(c => c[0])).toEqual(adds.map(a => a.id));
});

it("keeps a run the editor opened into its requests open as Scarlet starts the first, one more joins it, or one is taken out", async () => {
  const onRemove = vi.fn();
  const texts = () => [...container.querySelectorAll(".queue-row:not(.queue-batch) .queue-target")].map(t => t.textContent);
  await show({ items: adds, onRemove });
  await act(async () => container.querySelector<HTMLButtonElement>(".queue-batch-open")!.click());
  expect(texts()).toEqual(adds.map(a => a.target));
  // Scarlet starts the first request, so it leaves the queue: the other four stay as they were shown.
  await show({ items: adds.slice(1), onRemove });
  expect(texts()).toEqual(adds.slice(1).map(a => a.target));
  expect(container.querySelector(".queue-batch-open")).toBeNull();
  expect(container.querySelector(".queue-batch-close")?.textContent).toBe("Show as one");
  // Add pressed on another to-do joins the run, and the last of them is taken out: still each on its own.
  await show({ items: [...adds.slice(1), add("a9", "15:40")], onRemove });
  expect(texts()).toEqual([...adds.slice(1).map(a => a.target), "Edit at 15:40"]);
  await show({ items: adds.slice(1, 4), onRemove });
  expect(texts()).toEqual(adds.slice(1, 4).map(a => a.target));
  // Show as one folds it, and it stays folded as the queue moves on.
  await act(async () => container.querySelector<HTMLButtonElement>(".queue-batch-close")!.click());
  expect(container.querySelector(".queue-batch-open")?.textContent).toBe("Edit at 9:26, 11:12 +1");
  await show({ items: adds.slice(2, 4), onRemove });
  expect(container.querySelector(".queue-batch-open")?.textContent).toBe("Edit at 11:12, 13:56");
});

it("keeps a run folded once the editor folds it, also when its first request was held apart from it meanwhile", async () => {
  await show({ items: adds });
  await act(async () => container.querySelector<HTMLButtonElement>(".queue-batch-open")!.click());
  // The first request now waits on the editor's calls, so it has a bubble of its own; the rest are still shown each.
  await show({ items: adds, waits: "Waits for your calls" });
  expect(container.querySelectorAll(".queue-bubble").length).toBe(5);
  await act(async () => container.querySelector<HTMLButtonElement>(".queue-batch-close")!.click());
  expect(container.querySelector(".queue-batch-open")?.textContent).toBe("Edit at 9:26, 11:12 +2");
  // The calls are made and the first joins the run again: it stays one bubble.
  await show({ items: adds });
  expect(container.querySelector(".queue-batch-open")?.textContent).toBe("Edit at 8:53, 9:26 +3");
  expect(container.querySelectorAll(".queue-bubble").length).toBe(1);
});

it("says what each request starts after on one line, and why on hover, in place of Up next", async () => {
  // 2026-12-03: a fix at 3:04 read "Up next" with nothing saying what it waited for.
  await show({ items: [
    { id: "q1", text: "Fix the typo at 3:04", status: "After 2:44", why: "Starts after 2:44, which is working on the whole video" },
    { id: "q2", text: "Add captions", status: "Starting…", why: "Starting…" },
    { id: "q3", text: "Check the levels" },
  ] });
  expect(markers()).toEqual(["After 2:44", "Starting…", "Queued"]);
  expect([...container.querySelectorAll(".queue-next")].map(line => line.getAttribute("title")))
    .toEqual(["Starts after 2:44, which is working on the whole video", null, null]);
  expect(container.querySelectorAll(".queue-next.is-held")).toHaveLength(2);
  // What waits on the editor still wins for the first.
  await show({ items: [{ id: "q1", text: "Fix the typo", status: "Starting…" }], waits: "Waits for your calls" });
  expect(markers()).toEqual(["Waits for your calls"]);
});

it("says a run is up next when it comes first", async () => {
  await show({ items: adds });
  expect(container.querySelectorAll(".queue-bubble").length).toBe(1);
  expect(markers()).toEqual(["Up next"]);
});

it("keeps the pencil and remove buttons visible at rest alongside the play mark", async () => {
  const { readFileSync } = await import("node:fs");
  const simpleCss = readFileSync(`${import.meta.dirname}/../../simple.css`, "utf8");
  const workspaceCss = readFileSync(`${import.meta.dirname}/../../pages/simple/simpleWorkspace.css`, "utf8");
  const css = `${simpleCss}\n${workspaceCss}`.replace(/\/\*[\s\S]*?\*\//g, "");

  // No stylesheet rule should hide .queue-reword or .queue-remove at rest (including inside @media (hover: hover)).
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/\bopacity\s*:\s*0\b/.test(body!)) continue;
    expect(selectors).not.toMatch(/\.queue-(reword|remove)\b/);
  }

  const sheet = document.createElement("style");
  sheet.textContent = `${simpleCss}\n${workspaceCss}`;
  document.head.append(sheet);
  container.setAttribute("data-workspace", "");
  try {
    await show({ waits: "Waits for your calls", onStart: () => {}, onReword: () => {} });
    const row = container.querySelector<HTMLElement>(".queue-row")!;
    for (const selector of [".queue-start", ".queue-reword", ".queue-remove"]) {
      const btn = row.querySelector<HTMLButtonElement>(selector)!;
      expect(btn).not.toBeNull();
      expect(getComputedStyle(btn).opacity).not.toBe("0");
    }
  } finally {
    container.removeAttribute("data-workspace");
    sheet.remove();
  }
});

it("lets clicks on inline timestamps in a queued bubble seek without starting reword mode", async () => {
  const seek = vi.fn();
  const onReword = vi.fn();
  await act(async () => root.render(
    <TimestampClockContext.Provider value={{ duration: 120, seek }}>
      <QueueInChat items={[{ id: "q1", text: "Tighten the pause around 0:08 and check 0:12." }]} onRemove={() => {}} onReword={onReword} />
    </TimestampClockContext.Provider>,
  ));
  const stamps = [...container.querySelectorAll<HTMLButtonElement>(".queue-text .inline-timestamp")];
  expect(stamps.map(s => s.textContent)).toEqual(["0:08", "0:12"]);
  await act(async () => stamps[0]!.click());
  expect(seek).toHaveBeenCalledExactlyOnceWith(8);
  expect(onReword).not.toHaveBeenCalled();

  await act(async () => container.querySelector<HTMLElement>(".queue-text")!.click());
  expect(onReword).toHaveBeenCalledExactlyOnceWith("q1");
});
