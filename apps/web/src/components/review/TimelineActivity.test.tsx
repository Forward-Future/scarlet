// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TIMELINE_LANDING_MS, TimelineActivity, type TimelineCue } from "./TimelineActivity";

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const view = { start: 10, end: 20 };
const work: TimelineCue = { kind: "working", id: "a", start: 12, end: 15 };
const draw = (cues: TimelineCue[], interacting = false, shown = view) =>
  act(async () => root.render(<TimelineActivity cues={cues} trackWidth={1000} interacting={interacting} view={shown} />));
const marks = () => [...host.querySelectorAll<HTMLElement>("[data-cue]")];

it("paints only the visible part of working sections, merging overlaps without moving the underlying targets", async () => {
  const original = Object.freeze({ ...work, start: 8 });
  await draw([
    { ...work, id: "b", start: 14, end: 16 }, original,
    { ...work, id: "c", start: 19, end: 23 },
    { ...work, id: "outside", start: 2, end: 10 },
    { ...work, id: "gone", kind: "cut", start: 9, end: 11 },
    { ...work, id: "invalid", start: NaN },
  ]);
  const [first, second] = marks();
  expect(marks()).toHaveLength(2);
  expect([first?.style.left, first?.style.width, first?.dataset.openStart]).toEqual(["0px", "600px", "true"]);
  expect([second?.style.left, second?.style.width, second?.dataset.openEnd]).toEqual(["900px", "100px", "true"]);
  await draw([work], false, { start: 10, end: 10 });
  expect(host.children).toHaveLength(0);
});

it("leaves focus and hit testing to the editor and yields the whole seam during gestures", async () => {
  const editor = document.createElement("input");
  host.before(editor);
  editor.focus();
  try {
    await draw([work, { ...work, id: "join", kind: "cut", start: 18, end: 18, landedAt: Date.now() }]);
    expect(marks()).toHaveLength(2);
    expect(host.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelector("button, a, [role], [title], [tabindex]")).toBeNull();
    const css = readFileSync(`${import.meta.dirname}/TimelineActivity.css`, "utf8");
    expect(css).toMatch(/\.timeline-activity\s*\{[^}]*position: absolute;[^}]*pointer-events: none;/);
    expect(css).toContain(".timeline-panel:active .timeline-activity");
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.timeline-activity[^}]*animation: cue-working/);
    await draw([work], true);
    expect(host.children).toHaveLength(0);
    expect(document.activeElement).toBe(editor);
  } finally {
    editor.remove();
  }
});

it("keeps a landing's phase across redraws, resumes after a gesture without replay, and retires it in reduced motion too", async () => {
  const landed: TimelineCue = { ...work, kind: "edit", landedAt: Date.now() - 100 };
  await draw([landed, { ...landed, id: "duplicate" }]);
  expect(marks()).toHaveLength(1);
  const mark = marks()[0]!;
  const delay = () => marks()[0]?.style.getPropertyValue("--cue-delay");
  expect(delay()).toBe("-100ms");
  await act(async () => vi.advanceTimersByTime(200));
  await draw([landed], false, { start: 11, end: 21 });
  expect(marks()[0]).toBe(mark);
  expect(delay()).toBe("-100ms");
  await draw([landed], true);
  await act(async () => vi.advanceTimersByTime(300));
  await draw([landed]);
  expect(delay()).toBe("-600ms");
  await act(async () => vi.advanceTimersByTime(TIMELINE_LANDING_MS - 600));
  expect(marks()).toHaveLength(0);
  await draw([], true);
  await draw([landed]);
  expect(marks()).toHaveLength(0);
});

it("closes the actual removed stretch toward its join, reserving a short hint for a join of unknown length", async () => {
  const cut: TimelineCue = { ...work, kind: "cut", landedAt: Date.now() };
  await draw([cut, { ...cut, id: "join", start: 17, end: 17 }]);
  expect(marks().map(mark => [mark.style.left, mark.style.width])).toEqual([["200px", "300px"], ["700px", "24px"]]);
});

it("centers short sections at 10px and leaves a long bracket at its actual width", async () => {
  const tiny = Object.freeze({ ...work, start: 34, end: 38 });
  await draw([tiny, { ...work, id: "long", start: 310, end: 352 }], false, { start: 0, end: 1000 });
  expect(marks().map(m => [m.style.left, m.style.width])).toEqual([["31px", "10px"], ["310px", "42px"]]);
  await draw([{ ...tiny, kind: "edit", landedAt: Date.now() }], false, { start: 0, end: 1000 });
  expect(marks()[0]?.style.left).toBe("31px");
  expect(marks()[0]?.style.width).toBe("10px");
  await draw([tiny], false, { start: 30, end: 40 });
  expect(marks()[0]?.style.width).toBe("400px");
});

it("keeps the full bracket at both edges and closes short cuts onto the real join", async () => {
  const cut: TimelineCue = { ...work, kind: "cut", landedAt: Date.now() };
  await draw([{ ...cut, start: 0, end: 2 }, { ...cut, id: "middle", start: 34, end: 38 },
    { ...cut, id: "last", start: 999, end: 1000 }], false, { start: 0, end: 1000 });
  expect(marks().map(m => [m.style.left, m.style.width, m.style.getPropertyValue("--cue-join")]))
    .toEqual([["0px", "10px", "0px"], ["31px", "10px", "3px"], ["990px", "10px", "9px"]]);
});
