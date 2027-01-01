// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MarkedRange } from "../../stores/ui";
import { useRangePicker } from "../../stores/rangePicker";
import { resetShortcutsStore, useShortcutsStore } from "../../stores/shortcuts";
import { TimelineScrubber } from "./TimelineScrubber";
import { HOLD_MS, LOUPE_PICTURES, LOUPE_PX_PER_FRAME, orderedRange, RangeLoupe, rangeEdges, snapTime } from "./TimelineRange";
import { useEditCardShortcuts, useOutsideClearMarkedRange } from "../../pages/simple/workspaceHooks";

/** The timeline by itself, a thousand pixels wide over 3000 seconds: three seconds a pixel. */
let root: Root;
let container: HTMLDivElement;
const seeks: number[] = [], picks: number[] = [];
const marked = vi.fn<(range: MarkedRange | undefined, byKey?: boolean) => void>();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  seeks.length = picks.length = 0;
  marked.mockClear();
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1000 });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1000, bottom: 40, width: 1000, height: 40, x: 0, y: 0, toJSON() {} });
  Object.defineProperty(HTMLElement.prototype, "setPointerCapture", { configurable: true, value() {} });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetShortcutsStore();
  useRangePicker.getState().cancel();
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const gap = { start: 600, end: 660, label: "Cut at 10:00", title: "Cut at 10:00", skipped: false };
const show = (range?: MarkedRange) => act(async () => root.render(
  <TimelineScrubber start={0} duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)}
    range={range} onRange={marked} fps={30} gaps={[gap]} marks={[]} />));
const event = (type: string, x: number) => new PointerEvent(type, { pointerId: 1, button: 0, isPrimary: true, clientX: x, bubbles: true });
const press = (selector: string, x: number) => act(async () => { container.querySelector(selector)!.dispatchEvent(event("pointerdown", x)); });
const move = (x: number) => act(async () => { document.dispatchEvent(event("pointermove", x)); });
const release = (x: number) => act(async () => { document.dispatchEvent(event("pointerup", x)); });
// Esc goes where the editor's keys go: a pressed handle has focus, and its own Esc clears the range.
const escape = () => act(async () => { (document.activeElement ?? window).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });

it("finds the edge a dragged end lands on, and keeps a range's ends in order and a frame apart", () => {
  expect(rangeEdges({ start: 5, end: 9 }, [{ start: 20, end: 22 }], [{ time: 9 }, { time: 30 }])).toEqual([5, 9, 20, 22, 30]);
  expect(snapTime(8.8, [5, 9, 20], .5)).toBe(9);
  expect(snapTime(8.4, [5, 9, 20], .5)).toBeUndefined();
  expect(orderedRange(12, 4, 0, 60, 30)).toEqual({ start: 4, end: 12 });
  // Both ends on one frame still mark a frame, inside the video.
  const frame = orderedRange(60, 60, 0, 60, 30);
  expect(frame.end).toBe(60);
  expect(frame.end - frame.start).toBeCloseTo(1 / 30);
});

it("hides draft timestamps while dragging or holding a range and restores them when cleared", async () => {
  const render = (range?: MarkedRange) => act(async () => root.render(
    <TimelineScrubber duration={100} playhead={0} frameAt={() => undefined} onSeek={() => {}}
      typedTimes={[11, 16]} range={range} onRange={marked} />));
  const lines = () => container.querySelectorAll(".timeline-message-time");
  await render();
  expect(lines()).toHaveLength(2);
  await press(".timeline-range-zone", 117);
  await move(167);
  expect(lines()).toHaveLength(0);
  await release(167);
  await render(marked.mock.calls[0]![0]);
  expect(container.querySelectorAll(".timeline-range-handle")).toHaveLength(2);
  expect(lines()).toHaveLength(0);
  await render();
  expect(lines()).toHaveLength(2);
});

it("marks a stretch with a drag along the ruler, and lands its end on a cut it comes near", async () => {
  await show();
  await press(".timeline-range-zone", 100);
  // 585 s is five pixels short of the footage a cut took out at 600 s.
  await move(195);
  await release(195);
  expect(marked).toHaveBeenCalledExactlyOnceWith({ start: 300, end: 600 });
  // The video followed the end that moved, and no moment was picked for the message.
  expect(seeks.at(-1)).toBe(600);
  expect(picks).toEqual([]);
  // Further from the cut than it reaches, the end stays where it was let go.
  await press(".timeline-range-zone", 100);
  await move(150);
  await release(150);
  expect(marked).toHaveBeenLastCalledWith({ start: 300, end: 450 });
});

it("lets the message box claim one drag anywhere, even over a cut, without making a click a time or a seek", async () => {
  const onGap = vi.fn(), onAddTime = vi.fn(), released = vi.fn();
  useRangePicker.getState().begin();
  await act(async () => root.render(
    <TimelineScrubber duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)}
      onScrubStart={() => released} onAddTime={onAddTime} onSelectTime={t => picks.push(t)}
      onRange={marked} gaps={[{ ...gap, skipped: true }]} onGap={onGap} />));
  const guide = () => container.querySelector(".timeline-range-guide");
  expect(guide()?.textContent).toContain("Drag to select a range");
  await press(".timeline-lanes", 100);
  await release(101);
  expect(released).toHaveBeenCalledWith({ marked: true });
  expect(guide()).not.toBeNull();
  expect(seeks).toEqual([]);
  expect(marked).not.toHaveBeenCalled();
  await press(".simple-timeline-gap", 210);
  await move(150);
  await release(150);
  expect(marked).toHaveBeenCalledExactlyOnceWith({ start: 450, end: 630, fromComposer: true });
  expect(guide()).toBeNull();
  expect(picks).toEqual([]);
  expect(onAddTime).not.toHaveBeenCalled();
  expect(onGap).not.toHaveBeenCalled();
  // Normal handling returns as soon as the selection lands.
  await press(".simple-timeline-gap", 210);
  expect(onGap).toHaveBeenCalledOnce();
});

it("cancels a new selection during the drag and restores the old range", async () => {
  await show({ start: 300, end: 450 });
  for (const cancel of [escape, () => act(async () => useRangePicker.getState().cancel())]) {
    await act(async () => useRangePicker.getState().begin());
    expect(container.querySelector(".timeline-range-pill")).toBeNull();
    await press(".timeline-slider", 430);
    await move(470);
    await cancel();
    await release(470);
    expect(container.querySelector(".timeline-range-guide")).toBeNull();
    expect(container.querySelector(".timeline-range-pill")?.textContent).toContain("5:00 – 7:30");
    expect(marked).not.toHaveBeenCalled();
  }
});

it("keeps the playhead but omits the duplicate clock underneath a selection handle", async () => {
  await show({ start: 30, end: 100, fromComposer: true });
  expect(container.querySelector(".timeline-playhead")).not.toBeNull();
  expect(container.querySelector(".timeline-playhead-time")).toBeNull();
  await show({ start: 30, end: 450, fromComposer: true });
  expect(container.querySelector(".timeline-playhead-time")).not.toBeNull();
});

it("keeps a menu-picked range on handle adjustments but starts a fresh range on a ruler drag", async () => {
  await show({ start: 300, end: 450, fromComposer: true });
  await press(".timeline-range-handle.is-end", 150);
  await move(175);
  await release(175);
  expect(marked).toHaveBeenLastCalledWith({ start: 300, end: 525, fromComposer: true });
  await act(async () => {
    container.querySelector(".timeline-range-handle.is-start")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(marked).toHaveBeenLastCalledWith({ start: 300 + 1 / 30, end: 450, fromComposer: true }, true);
  await press(".timeline-range-zone", 300);
  await move(350);
  await release(350);
  expect(marked).toHaveBeenLastCalledWith({ start: 900, end: 1050 });
});

it("scrubs from the playhead cap or its time on the ruler, including past the start", async () => {
  await show();
  const slider = container.querySelector<HTMLElement>(".timeline-slider")!;
  Object.defineProperty(slider.querySelector(".timeline-lanes")!, "offsetTop", { value: 30 });
  // This layer is as wide as the slider. Its right edge is the playhead, about 33 px in.
  slider.querySelector<HTMLElement>(".timeline-playhead")!.getBoundingClientRect = () => new DOMRect(100 / 3 - 1000, 18, 1000, 24);
  slider.querySelector<HTMLElement>(".timeline-playhead-label")!.getBoundingClientRect = () => new DOMRect(31, 1, 60, 16);
  const drag = async (x: number, y: number, to: number) => {
    const pointer = (type: string, clientX: number) => new PointerEvent(type, {
      pointerId: 1, button: 0, isPrimary: true, clientX, clientY: y, bubbles: true,
    });
    await act(async () => {
      slider.querySelector(".timeline-range-zone")!.dispatchEvent(pointer("pointerdown", x));
      slider.dispatchEvent(pointer("pointermove", to));
      slider.dispatchEvent(pointer("pointerup", to));
    });
  };
  await drag(38, 23, -40);
  await drag(71, 9, 125);
  expect(marked).not.toHaveBeenCalled();
  expect(picks).toEqual([0, 375]);
  expect(container.querySelector(".timeline-range")).toBeNull();
});

it("still marks to the first frame from the ruler, or from the playhead with the range modifier", async () => {
  await act(async () => root.render(
    <TimelineScrubber duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)}
      onSelectTime={t => picks.push(t)} onRange={marked} onAddTime={() => {}} />));
  const ruler = container.querySelector<HTMLElement>(".timeline-range-zone")!;
  container.querySelector<HTMLElement>(".timeline-playhead")!.getBoundingClientRect = () => new DOMRect(100 / 3 - 1000, 18, 1000, 24);
  for (const [x, shiftKey] of [[120, false], [34, true]] as const) {
    await act(async () => {
      ruler.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0, isPrimary: true, clientX: x, clientY: 23, shiftKey, bubbles: true }));
    });
    await move(-20);
    await release(-20);
    expect(marked).toHaveBeenLastCalledWith({ start: 0, end: x * 3 });
  }
  expect(picks).toEqual([]);
});

it("tells the player a drag marked a range, so a paused video stays paused, and a press that it didn't", async () => {
  const released = vi.fn();
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)}
      onScrubStart={() => released} onRange={marked} fps={30} marks={[]} />));
  await press(".timeline-range-zone", 100);
  await move(150);
  await release(150);
  expect(released).toHaveBeenLastCalledWith({ marked: true });
  await press(".timeline-range-zone", 100);
  await release(101);
  expect(released).toHaveBeenLastCalledWith({ marked: false });
});

it("still moves the playhead on a press on the ruler that doesn't drag", async () => {
  await show();
  await press(".timeline-range-zone", 100);
  await release(101);
  expect(marked).not.toHaveBeenCalled();
  expect(seeks).toEqual([300]);
  expect(picks).toEqual([300]);
  // Below the ruler the timeline scrubs as it always did.
  await press(".timeline-slider", 200);
  expect(seeks).toEqual([300, 600]);
});

it("keeps the range through a click on the ruler, which still moves the playhead there", async () => {
  await show({ start: 300, end: 450 });
  await press(".timeline-range-zone", 700);
  await release(700);
  expect(marked).not.toHaveBeenCalled();
  expect(picks).toEqual([2100]);
});

it("opens the close-up on a press held still on the ruler, to draw a range by frames from there", async () => {
  await show();
  await press(".timeline-range-zone", 100);
  await act(async () => { await new Promise(done => setTimeout(done, HOLD_MS + 50)); });
  expect(container.querySelector(".timeline-range-loupe b")?.textContent).toBe("5:00.000");
  // Twenty pixels is 60 s on this timeline, and two frames in the close-up.
  await move(100 + 2 * LOUPE_PX_PER_FRAME);
  await release(100 + 2 * LOUPE_PX_PER_FRAME);
  expect(marked).toHaveBeenCalledOnce();
  expect(marked.mock.lastCall![0]!.start).toBe(300);
  expect(marked.mock.lastCall![0]!.end).toBeCloseTo(300 + 2 / 30);
  expect(picks).toEqual([]);
  // Held and let go without moving, it draws nothing.
  marked.mockClear();
  await press(".timeline-range-zone", 100);
  await act(async () => { await new Promise(done => setTimeout(done, HOLD_MS + 50)); });
  await release(100);
  expect(marked).not.toHaveBeenCalled();
});

it("goes into the close-up when a drag stops and holds still, and the end it was moving carries on by frames", async () => {
  await show();
  await press(".timeline-range-zone", 100);
  await move(150);
  expect(container.querySelector(".timeline-range-loupe")).toBeNull();
  await act(async () => { await new Promise(done => setTimeout(done, HOLD_MS + 50)); });
  expect(container.querySelector(".timeline-range-loupe b")?.textContent).toBe("7:30.000");
  // The close-up's strip has a picture for each frame, the end's frame under its line, and two spare either side.
  const strip = () => [...container.querySelectorAll<HTMLElement>(".timeline-range-loupe-picture")];
  expect(strip()).toHaveLength(LOUPE_PICTURES + 4);
  expect(container.querySelector<HTMLElement>(".timeline-range-loupe-picture.is-now")?.dataset.frame).toBe(String(450 * 30));
  // The held frame is the biggest, and its neighbours step down in size the further they are from it.
  const width = (frame: number) => parseFloat(container.querySelector<HTMLElement>(`.timeline-range-loupe-picture[data-frame="${frame}"]`)!.style.width);
  const held = 450 * 30;
  expect(width(held)).toBeGreaterThan(width(held + 1));
  expect(width(held + 1)).toBeGreaterThan(width(held + 2));
  expect(width(held - 1)).toBe(width(held + 1));
  const loupe = container.querySelector<HTMLElement>(".timeline-range-loupe")!.style.left;
  // A frame on, the strip slides by one picture under the line, and the close-up stays where it opened.
  await move(150 + LOUPE_PX_PER_FRAME);
  expect(container.querySelector<HTMLElement>(".timeline-range-loupe-picture.is-now")?.dataset.frame).toBe(String(450 * 30 + 1));
  expect(width(held + 1)).toBeGreaterThan(width(held));
  expect(container.querySelector<HTMLElement>(".timeline-range-loupe")!.style.left).toBe(loupe);
  await release(150 + LOUPE_PX_PER_FRAME);
  expect(marked).toHaveBeenCalledOnce();
  expect(marked.mock.lastCall![0]!.end).toBeCloseTo(450 + 1 / 30);
});

it("keeps the range through a scrub and a click on the timeline away from it, so it can be played and adjusted", async () => {
  await show({ start: 300, end: 450 });
  const slider = ".timeline-slider";
  // A scrub away from it keeps it.
  await press(slider, 600);
  await act(async () => { container.querySelector(slider)!.dispatchEvent(event("pointermove", 650)); });
  await act(async () => { container.querySelector(slider)!.dispatchEvent(event("pointerup", 650)); });
  expect(marked).not.toHaveBeenCalled();
  // A click inside it keeps it too.
  await press(slider, 120);
  await act(async () => { container.querySelector(slider)!.dispatchEvent(event("pointerup", 120)); });
  expect(marked).not.toHaveBeenCalled();
  // A click away from it moves the playhead there and keeps it, so the editor can play into it.
  await press(slider, 600);
  await act(async () => { container.querySelector(slider)!.dispatchEvent(event("pointerup", 600)); });
  expect(marked).not.toHaveBeenCalled();
});

it("keeps an end moved from the keyboard inside a video whose length falls between frames", async () => {
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={10.02} playhead={9} frameAt={() => undefined} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)}
      range={{ start: 9, end: 10 }} onRange={marked} fps={30} marks={[]} />));
  const end = () => container.querySelector<HTMLButtonElement>(".timeline-range-handle.is-end");
  await act(async () => { end()!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  expect(marked.mock.lastCall![0]!.end).toBeLessThanOrEqual(10.02);
  expect(seeks.at(-1)).toBeLessThanOrEqual(10.02);
});

it("moves an end a frame at a time from the keyboard, and Esc takes the range off", async () => {
  await show({ start: 300, end: 450 });
  const end = container.querySelector<HTMLButtonElement>(".timeline-range-handle.is-end")!;
  const key = (init: KeyboardEventInit) => act(async () => { end.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init })); });
  await key({ key: "ArrowRight" });
  expect(marked.mock.lastCall![0]!.end).toBeCloseTo(450 + 1 / 30);
  await key({ key: "ArrowLeft", shiftKey: true });
  expect(marked.mock.lastCall![0]!.end).toBeCloseTo(450 - 10 / 30);
  // The arrows were the handle's: the playhead went to the end that moved, and nowhere by the timeline's own skip.
  expect(picks).toEqual([]);
  await key({ key: "Escape" });
  expect(marked).toHaveBeenLastCalledWith(undefined);
});

it("opens a close-up on a handle held still, where the end moves a frame at a time", async () => {
  await show({ start: 300, end: 450 });
  await press(".timeline-range-handle.is-end", 150);
  expect(container.querySelector(".timeline-range-loupe")).toBeNull();
  await act(async () => { await new Promise(done => setTimeout(done, HOLD_MS + 50)); });
  expect(container.querySelector(".timeline-range-loupe b")?.textContent).toBe("7:30.000");
  // Thirty pixels is 90 s on this timeline, and three frames in the close-up.
  await move(150 + 3 * LOUPE_PX_PER_FRAME);
  await release(150 + 3 * LOUPE_PX_PER_FRAME);
  expect(marked).toHaveBeenCalledOnce();
  expect(marked.mock.lastCall![0]!.end).toBeCloseTo(450 + 3 / 30);
  expect(container.querySelector(".timeline-range-loupe")).toBeNull();
});

it("adjusts an end by dragging its handle, landing on a cut's edge", async () => {
  await show({ start: 300, end: 450 });
  await press(".timeline-range-handle.is-end", 150);
  await move(222);
  await release(222);
  // 666 s is two pixels past the end of the cut footage at 660 s.
  expect(marked).toHaveBeenCalledExactlyOnceWith({ start: 300, end: 660 });
});

it("shows a range pill with an × button directly above the marked range, hidden while dragging", async () => {
  await show({ start: 300, end: 450 });
  const pill = () => container.querySelector<HTMLElement>(".timeline-range-pill");
  const clearBtn = () => container.querySelector<HTMLButtonElement>(".timeline-range-clear");
  expect(pill()?.textContent).toBe("5:00 – 7:30");
  expect(clearBtn()?.getAttribute("aria-label")).toBe("Clear marked range");
  // While dragging a handle, the floating pill yields to the live range readout.
  await press(".timeline-range-handle.is-end", 150);
  await move(170);
  expect(pill()).toBeNull();
  await release(170);
  expect(pill()).not.toBeNull();
  // Clicking × clears the range without seeking or picking a moment on the timeline.
  marked.mockClear();
  seeks.length = picks.length = 0;
  await act(async () => {
    clearBtn()!.dispatchEvent(event("pointerdown", 125));
    clearBtn()!.click();
  });
  expect(marked).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(seeks).toEqual([]);
  expect(picks).toEqual([]);
});

it("opens the ruler's range menu at once while the range is out of view, and not later unasked", async () => {
  const view = (start: number) => act(async () => root.render(
    <TimelineScrubber start={start} duration={1000} playhead={start} frameAt={() => undefined} onSeek={() => {}}
      range={{ start: 300, end: 450 }} onRange={marked} fps={30} />));
  const menu = () => document.querySelector('[role="menu"][aria-label="Marked range"]');
  await view(1500);
  expect(container.querySelector(".timeline-range-pill")).toBeNull();
  await act(async () => {
    container.querySelector(".timeline-range-zone")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 500, clientY: 5 }));
  });
  expect(menu()).not.toBeNull();
  await escape();
  expect(menu()).toBeNull();
  await view(0);
  expect(container.querySelector(".timeline-range-pill")).not.toBeNull();
  expect(menu()).toBeNull();
});

it("clears the range on ruler double-click, right-click menu, Delete, Backspace, and Option/Alt+X", async () => {
  await show({ start: 300, end: 450 });
  // Double-clicking the ruler clears the range.
  await act(async () => {
    container.querySelector(".timeline-range-zone")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  });
  expect(marked).toHaveBeenLastCalledWith(undefined);

  // Right-clicking outside the range does not open the range menu.
  marked.mockClear();
  await act(async () => {
    container.querySelector(".timeline-slider")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 800, clientY: 30 }));
  });
  expect(document.querySelector('[role="menu"][aria-label="Marked range"]')).toBeNull();

  // Right-clicking inside the range opens the menu; Esc closes just the menu without clearing the range.
  await act(async () => {
    container.querySelector(".timeline-slider")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 125, clientY: 30 }));
  });
  const menu = () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Marked range"]');
  expect(menu()).not.toBeNull();
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(menu()).toBeNull();
  expect(marked).not.toHaveBeenCalled();

  // Right-clicking the pill opens the menu, and clicking Clear range clears it.
  await act(async () => {
    container.querySelector(".timeline-range-pill")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 125, clientY: 5 }));
  });
  expect(menu()).not.toBeNull();
  await act(async () => {
    menu()!.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click();
  });
  expect(menu()).toBeNull();
  expect(marked).toHaveBeenCalledExactlyOnceWith(undefined);

  // Focused handles also accept Delete, Backspace, and Option/Alt+X (including macOS `≈` with code KeyX).
  const end = container.querySelector<HTMLButtonElement>(".timeline-range-handle.is-end")!;
  expect(end.title).toContain("Esc to clear");
  for (const init of [
    { key: "Delete" },
    { key: "Backspace" },
    { key: "x", altKey: true },
    { key: "≈", code: "KeyX", altKey: true },
  ]) {
    marked.mockClear();
    await act(async () => { end.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
    expect(marked).toHaveBeenCalledExactlyOnceWith(undefined);
  }
});

// ⌘Tab or a system dialog in the middle of a drag takes the release with it: the drag ends there, as a cancelled one.
it("drops a drag whose release was lost with the window, so the next click doesn't land a stale stretch", async () => {
  const released = vi.fn();
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)}
      onScrubStart={() => released} onRange={marked} fps={30} marks={[]} />));
  await press(".timeline-range-zone", 100);
  await move(150);
  expect(container.querySelector(".timeline-range")).not.toBeNull();
  await act(async () => { window.dispatchEvent(new Event("blur")); });
  expect(container.querySelector(".timeline-range")).toBeNull();
  expect(released).toHaveBeenLastCalledWith({ marked: false });
  // The next click, anywhere, is no end of that drag.
  await release(400);
  expect(marked).not.toHaveBeenCalled();
  // And the ruler takes a new drag.
  await press(".timeline-range-zone", 100);
  await move(150);
  await release(150);
  expect(marked).toHaveBeenCalledExactlyOnceWith({ start: 300, end: 450 });
});

it("cancels a range handle drag on Esc without clearing the range, and clears it on the next Esc", async () => {
  const cleared = vi.fn();
  function Harness() {
    useOutsideClearMarkedRange(true, cleared);
    return <TimelineScrubber start={0} duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)}
      range={{ start: 300, end: 450 }} onRange={marked} fps={30} marks={[]} />;
  }
  await act(async () => root.render(<Harness />));
  await press(".timeline-range-handle.is-end", 150);
  await move(200);
  expect(container.querySelector(".timeline-range-handle.is-held")).not.toBeNull();
  await escape();
  expect(cleared).not.toHaveBeenCalled();
  expect(container.querySelector(".timeline-range-handle.is-held")).toBeNull();
  await release(200);
  expect(marked).not.toHaveBeenCalled();
  // Once no drag is active, the next Esc clears the range.
  await escape();
  expect(cleared).toHaveBeenCalledTimes(1);
});

it("cancels drawing a range on Esc without closing an open edit card, and closes it on the next Esc", async () => {
  const closeEdit = vi.fn();
  const released = vi.fn();
  function Harness() {
    useEditCardShortcuts(true, () => {}, closeEdit);
    return <TimelineScrubber start={0} duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)}
      onScrubStart={() => released} onRange={marked} fps={30} marks={[]} />;
  }
  await act(async () => root.render(<Harness />));
  await press(".timeline-range-zone", 100);
  await move(150);
  expect(container.querySelector(".timeline-range.is-live")).not.toBeNull();
  await escape();
  expect(closeEdit).not.toHaveBeenCalled();
  expect(container.querySelector(".timeline-range")).toBeNull();
  expect(released).toHaveBeenLastCalledWith({ marked: true });
  await release(150);
  expect(marked).not.toHaveBeenCalled();
  expect(picks).toEqual([]);
  // Once no drag is active, the next Esc closes the card.
  await escape();
  expect(closeEdit).toHaveBeenCalledTimes(1);
});

it("scales the magnified strip cleanly on narrower timelines so both sides stay in view", async () => {
  const clientWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(582);
  try {
    await show();
    await press(".timeline-range-zone", 100);
    await act(async () => { await new Promise(done => setTimeout(done, HOLD_MS + 50)); });
    const loupe = container.querySelector<HTMLElement>(".timeline-range-loupe")!;
    const base = parseFloat(loupe.style.getPropertyValue("--loupe-picture"));
    expect(base).toBeGreaterThan(50);
    expect(base).toBeLessThan(88);
    const held = 300 * 30;
    const width = (frame: number) => parseFloat(loupe.querySelector<HTMLElement>(`.timeline-range-loupe-picture[data-frame="${frame}"]`)!.style.width);
    expect(width(held)).toBeCloseTo(base * 2.4, 2);
    expect(width(held)).toBeGreaterThan(width(held + 1));
    expect(width(held - 1)).toBeCloseTo(width(held + 1), 2);
    await release(100);
  } finally {
    clientWidth.mockRestore();
  }
});

it.each([
  ["30", 30], ["29.97", 30000 / 1001], ["23.976", 24000 / 1001], ["59.94", 60000 / 1001],
] as const)("puts the close-up's tall tick on the first frame of its second at %s fps, however far in", async (_name, fps) => {
  // The tall ticks in the strip round a frame, each with its time.
  const seconds = async (frame: number) => {
    await act(async () => root.render(<RangeLoupe time={frame / fps} at={50} fps={fps} last={1e6} pictureAspect={16 / 9} />));
    return [...container.querySelectorAll<HTMLElement>(".timeline-range-loupe-tick.is-second")]
      .map(tick => [Number(tick.parentElement!.dataset.frame), tick.nextElementSibling?.textContent]);
  };
  expect(await seconds(0)).toEqual([[0, "0:00"]]);
  const tenMinutes = Math.ceil(600 * fps);
  expect(await seconds(tenMinutes)).toEqual([[tenMinutes, "10:00"]]);
});

it("uses the chosen modifier on a focused range end without changing plain arrows or accepting extra modifiers", async () => {
  useShortcutsStore.getState().setBinding("nudgeEdge", "Alt");
  await show({ start: 300, end: 450 });
  const end = container.querySelector<HTMLButtonElement>(".timeline-range-handle.is-end")!;
  const key = (init: KeyboardEventInit) => act(async () => {
    end.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, ...init }));
  });
  await key({ altKey: true });
  expect(marked.mock.lastCall?.[0]?.end).toBeCloseTo(450 + 10 / 30);
  expect(picks).toEqual([]);
  await key({ shiftKey: true });
  await key({ shiftKey: true, altKey: true });
  expect(marked).toHaveBeenCalledTimes(1);
  await key({});
  expect(marked.mock.lastCall?.[0]?.end).toBeCloseTo(450 + 1 / 30);
});

it("uses the remapped modifier for times and ranges across the timeline while the ruler still works alone", async () => {
  const addTime = vi.fn();
  useShortcutsStore.getState().setBinding("markTimeRange", "Alt");
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)}
      onSelectTime={t => picks.push(t)} onAddTime={addTime} onRange={marked} fps={30} marks={[]} />));
  const slider = container.querySelector<HTMLElement>(".timeline-slider")!;
  const ruler = container.querySelector<HTMLElement>(".timeline-range-zone")!;
  expect(ruler.title).toMatch(/Alt|Option/);
  const down = (node: HTMLElement, keys: PointerEventInit) => act(async () => {
    node.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0, isPrimary: true, clientX: 100, bubbles: true, ...keys }));
  });
  await down(slider, { altKey: true });
  await release(100);
  expect(addTime).toHaveBeenCalledWith(300);
  await down(ruler, { shiftKey: true });
  await release(100);
  expect(addTime).toHaveBeenCalledTimes(1);
  expect(picks).toEqual([300]);
  for (const target of [slider, ruler]) {
    await down(target, { altKey: target === slider });
    await move(120);
    await release(120);
    expect(marked).toHaveBeenCalledWith({ start: 300, end: 360 });
    marked.mockClear();
  }
});

it.each([
  ["an open cut's band", ".simple-timeline-band", 450],
  ["footage this side skips", ".simple-timeline-gap:not(.is-call)", 210],
  ["a waiting call's footage", ".simple-timeline-gap.is-call", 610],
  ["an edit's tick", ".simple-timeline-hover", 800],
] as const)("adds a time or marks a range from a modified press on %s, which a plain press still plays or opens", async (_name, part, x) => {
  const addTime = vi.fn(), opened = vi.fn();
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)}
      onAddTime={addTime} onRange={marked} onBand={opened} onGap={opened} fps={30}
      highlight={{ view: { start: 1200, end: 1500 }, band: { start: 1200, end: 1500 }, keepView: true }}
      gaps={[{ ...gap, skipped: true }, { ...gap, start: 1800, end: 1860, skipped: true, call: true, open: opened }]}
      marks={[{ time: 2400, title: "Captions", open: opened }]} />));
  const down = (keys: PointerEventInit = {}) => act(async () => {
    container.querySelector(part)!.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0, isPrimary: true, clientX: x, bubbles: true, ...keys }));
  });
  await down({ shiftKey: true });
  await release(x);
  expect(addTime).toHaveBeenCalledExactlyOnceWith(x * 3);
  await down({ shiftKey: true });
  await move(x + 90);
  await release(x + 90);
  expect(marked).toHaveBeenCalledExactlyOnceWith({ start: x * 3, end: (x + 90) * 3 });
  // A modifier chosen since the timeline was drawn takes over.
  await act(async () => useShortcutsStore.getState().setBinding("markTimeRange", "Alt"));
  await down({ altKey: true });
  await release(x);
  expect(addTime).toHaveBeenCalledTimes(2);
  expect(opened).not.toHaveBeenCalled();
  await down();
  await release(x);
  expect(opened).toHaveBeenCalledOnce();
  expect(addTime).toHaveBeenCalledTimes(2);
  expect(picks).toEqual([]);
});

it("shows the time a press adds, not the edit's own, over an amber tick while the modifier is held", async () => {
  const addTime = vi.fn(), opened = vi.fn();
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)}
      onAddTime={addTime} onRange={marked} fps={30} marks={[{ time: 2400, title: "Captions", state: "check", need: "Check this caption", open: opened }]} />));
  const tick = container.querySelector(".simple-timeline-hover")!;
  const send = async (target: EventTarget, e: Event) => {
    await act(async () => { target.dispatchEvent(e); });
    // The card is painted on the next frame.
    await act(async () => { await new Promise(requestAnimationFrame); });
  };
  const card = () => [".scrub-preview-time", ".simple-timeline-need, .simple-timeline-add"].map(part => container.querySelector(part)?.textContent);
  // Three pixels from the tick, nine seconds after the edit.
  await send(tick, event("pointermove", 803));
  expect(card()).toEqual(["40:00.000", "Check this caption"]);
  await send(window, new KeyboardEvent("keydown", { key: "Shift", shiftKey: true }));
  expect(card()).toEqual(["40:09.000", "Click to add this time · drag for a range"]);
  await send(tick, new PointerEvent("pointerdown", { pointerId: 1, button: 0, isPrimary: true, clientX: 803, bubbles: true, shiftKey: true }));
  await release(803);
  expect(addTime).toHaveBeenCalledExactlyOnceWith(2409);
  expect(opened).not.toHaveBeenCalled();
  await send(window, new KeyboardEvent("keyup", { key: "Shift" }));
  await send(tick, event("pointermove", 803));
  expect(card()).toEqual(["40:00.000", "Check this caption"]);
});

it("keeps a handle nudge from also clearing a range or switching edits with an overlapping shortcut", async () => {
  const cleared = vi.fn(), step = vi.fn();
  const { setBinding } = useShortcutsStore.getState();
  setBinding("nudgeEdge", "Alt");
  setBinding("clearRange", "Alt+ArrowLeft");
  setBinding("nextEdit", "Alt+ArrowRight");
  function Harness() {
    useOutsideClearMarkedRange(true, cleared);
    useEditCardShortcuts(true, step, () => {});
    return <TimelineScrubber start={0} duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)}
      range={{ start: 300, end: 450 }} onRange={marked} fps={30} marks={[]} />;
  }
  await act(async () => root.render(<Harness />));
  const end = container.querySelector<HTMLButtonElement>(".timeline-range-handle.is-end")!;
  const pressArrow = (target: EventTarget, key: string) => act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, altKey: true, bubbles: true, cancelable: true }));
  });
  await pressArrow(end, "ArrowRight");
  await pressArrow(end, "ArrowLeft");
  expect(step).not.toHaveBeenCalled();
  expect(cleared).not.toHaveBeenCalled();
  expect(marked.mock.lastCall?.[0]?.end).toBeCloseTo(450 - 10 / 30);
  await pressArrow(window, "ArrowRight");
  await pressArrow(window, "ArrowLeft");
  expect(step).toHaveBeenCalledOnce();
  expect(cleared).toHaveBeenCalledOnce();
});
