// @vitest-environment happy-dom
import { act } from "react";
import { createStore } from "zustand";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyOps, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { flushSaves } from "../../lib/pendingSaves";
import { useHotkeys } from "../../lib/hotkeys";
import { buildDisplayClock } from "../../lib/timelineDisplayClock";
import { matchesShortcut } from "../../stores/shortcuts";
import { TimelineRuler } from "./TimelineRuler";
import { EditHoverContext, TimelineScrubber, type TimelineGap } from "./TimelineScrubber";
import { useEditCardShortcuts } from "../../pages/simple/workspaceHooks";

/** The timeline by itself, a thousand pixels wide, with no pictures or sound to draw. */
let root: Root;
let container: HTMLDivElement;
const seeks: number[] = [], picks: number[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  seeks.length = picks.length = 0;
  released.mockClear();
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1000 });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1000, bottom: 40, width: 1000, height: 40, x: 0, y: 0, toJSON() {} });
  Object.defineProperty(HTMLElement.prototype, "setPointerCapture", { configurable: true, value() {} });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const released = vi.fn();
const show = (zoom?: { start: number; end: number }) => act(async () => root.render(
  <TimelineScrubber start={0} duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)}
    onScrubStart={() => released} highlight={zoom && { view: zoom, band: zoom }} />));
const pointer = (type: string, x: number, y = 0) => act(async () => {
  container.querySelector(".timeline-slider")!.dispatchEvent(new PointerEvent(type, { pointerId: 1, button: 0, isPrimary: true, clientX: x, clientY: y, bubbles: true }));
});
/** The zoom to or from a highlighted change has run its course. */
const zoomed = () => act(async () => { await new Promise(done => setTimeout(done, 400)); });

it("reads a press against the stretch the timeline showed when it began, though the press itself changes what it shows", async () => {
  // Zoomed to an open edit at 1:40 to 1:50.
  await show({ start: 100, end: 110 });
  await zoomed();
  await pointer("pointerdown", 760);
  expect(seeks).toEqual([107.6]);
  // An edit closes while the pointer is down, returning the timeline to the whole video.
  await show();
  await zoomed();
  // Let go where it was pressed: the playhead stays where the press put it. Read against the whole video, the same
  // spot was 38 minutes on, and the playhead and the message box's tag went there.
  await pointer("pointerup", 760);
  expect(seeks).toEqual([107.6]);
  expect(picks).toEqual([107.6]);
});

it("greys the footage the playing side steps over, tags each gap where its tag fits, and hands a press in one to the caller", async () => {
  const pressed: [string, number][] = [];
  const gap = (start: number, end: number, label: string, shortLabel: string): TimelineGap => ({ start, end, label, shortLabel, title: label, skipped: true });
  // Zoomed to 1:40–1:50, 100 px a second, with three cuts' footage on the version shown and one far off.
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released}
      highlight={{ view: { start: 100, end: 110 }, band: { start: 102, end: 102.5 } }} onGap={(g, time) => pressed.push([g.label, time])}
      gaps={[gap(101, 101.5, "Cut at 1:41", "1:41"), gap(103, 106, "Cut at 1:43", "1:43"), gap(108, 108.2, "Cut at 1:48", "1:48"), gap(200, 201, "Cut at 3:20", "3:20")]} />));
  await zoomed();
  const gaps = () => [...container.querySelectorAll<HTMLElement>(".simple-timeline-gap")];
  expect(gaps().map(g => [g.style.left, g.classList.contains("is-skipped"), g.getAttribute("aria-hidden")])).toEqual([
    ["10%", true, "true"], ["30%", true, "true"], ["80%", true, "true"]]);
  // Whole where it fits, else its time, else nothing: a tag cut off mid-word reads as a mistake.
  expect(gaps().map(g => g.querySelector(".simple-timeline-gap-label")?.textContent ?? "")).toEqual(["1:41", "Cut at 1:43", ""]);
  // A press inside one plays it from there, and doesn't scrub.
  await act(async () => { gaps()[1]!.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0, isPrimary: true, clientX: 450, bubbles: true })); });
  expect(pressed).toEqual([["Cut at 1:43", 104.5]]);
  expect(seeks).toEqual([]);
  expect(released).not.toHaveBeenCalled();
});

it("opens a dotted cut on click (including a narrow unlabeled sliver) while still letting a drag scrub Before footage", async () => {
  const opened: string[] = [];
  const gap = (start: number, end: number, label: string, shortLabel: string): TimelineGap => ({
    start, end, label, shortLabel, title: label, skipped: false, open: () => opened.push(label),
  });
  // Zoomed to 1:40–1:50 (100 px/s): a wide cut (300–500 px) and a 4 px sliver (800–804 px) with no room for a label.
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)} onScrubStart={() => released}
      highlight={{ view: { start: 100, end: 110 }, band: { start: 102, end: 102.5 } }}
      gaps={[gap(103, 105, "Cut at 1:43", "1:43"), gap(108, 108.04, "Cut at 1:48", "1:48")]} />));
  await zoomed();
  const gaps = () => [...container.querySelectorAll<HTMLElement>(".simple-timeline-gap")];
  expect(gaps().map(g => g.classList.contains("is-clickable"))).toEqual([true, true]);
  expect(gaps().map(g => g.querySelector(".simple-timeline-gap-label")?.textContent ?? "")).toEqual(["Cut at 1:43", ""]);

  // Hovering near the 4 px sliver (center 802 px, within its 16 px hit zone) highlights it and aims the pointer.
  await pointer("pointermove", 808);
  expect(gaps()[1]!.classList.contains("is-hot")).toBe(true);
  expect(container.querySelector(".timeline-slider")!.classList.contains("is-gap-aimed")).toBe(true);

  // Clicking there opens that cut's edit without seeking or starting a scrub.
  await pointer("pointerdown", 808);
  await pointer("pointerup", 808);
  expect(opened).toEqual(["Cut at 1:48"]);
  expect(seeks).toEqual([]);
  expect(picks).toEqual([]);
  expect(released).not.toHaveBeenCalled();

  // Dragging across the wide dotted cut scrubs Before footage and does not open the cut.
  await pointer("pointerdown", 400);
  await pointer("pointermove", 460);
  await pointer("pointerup", 460);
  expect(opened).toEqual(["Cut at 1:48"]);
  expect(seeks.at(-1)).toBeCloseTo(104.6, 5);
  expect(picks).toEqual([104.6]);
  expect(released).toHaveBeenCalledTimes(1);
});

it("moves the hover between cuts without laying out unrelated labels and keeps the chat highlight through a redraw", async () => {
  const hover = createStore<number | undefined>(() => undefined);
  const readLabel = vi.fn(() => "Other cut");
  const readCurrent = vi.fn(() => false);
  const gaps = [
    { start: 10, end: 12, title: "", label: "", skipped: true },
    { start: 20, end: 22, title: "", label: "", skipped: true },
    { start: 30, end: 32, title: "", get label() { return readLabel(); }, skipped: true },
  ];
  const marks = [{ time: 10, title: "" }, { time: 20, title: "" }, { time: 30, title: "", get current() { return readCurrent(); } }];
  const draw = (selected = false) => act(async () => root.render(<EditHoverContext.Provider value={hover}>
    <TimelineScrubber duration={100} gaps={gaps} marks={[{ ...marks[0]!, current: selected }, ...marks.slice(1)]}
      onGap={() => {}} frameAt={() => undefined} onSeek={() => {}} />
  </EditHoverContext.Provider>));
  await draw();
  readLabel.mockClear();
  readCurrent.mockClear();
  const hot = (kind: string) => [...container.querySelectorAll<HTMLElement>(`.simple-timeline-${kind}.is-hot`)].map(el => el.style.left);
  await pointer("pointermove", 110);
  expect(hot("gap")).toEqual(["10%"]);
  await pointer("pointermove", 210);
  expect(hot("gap")).toEqual(["20%"]);
  await act(async () => { hover.setState(10); });
  const move = (x: number) => act(async () => {
    container.querySelector(".simple-timeline-hover")!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: x }));
  });
  await move(200);
  expect(hot("mark")).toEqual(["10%", "20%"]);
  expect(readLabel).not.toHaveBeenCalled();
  expect(readCurrent).not.toHaveBeenCalled();
  // Selecting the first marker replaces its class while both the pointer and chat still highlight edits.
  await draw(true);
  expect(hot("mark")).toEqual(["10%", "20%"]);
  await move(100);
  expect(hot("mark")).toEqual(["10%"]);
  await act(async () => { hover.setState(undefined); });
  expect(hot("mark")).toEqual(["10%"]);
  await move(800);
  expect(hot("mark")).toEqual([]);
  expect(hot("gap")).toEqual([]);
});

it("lets the next pointer move highlight a cut when an edit removes the last marker under the pointer", async () => {
  const draw = (marked: boolean) => act(async () => root.render(
    <TimelineScrubber duration={100} marks={marked ? [{ time: 10, title: "", open: () => {} }] : []}
      gaps={[{ start: 10, end: 12, title: "", label: "", skipped: true }]} onGap={() => {}}
      frameAt={() => undefined} onSeek={() => {}} />));
  await draw(true);
  const layer = container.querySelector(".simple-timeline-hover")!;
  await act(async () => { layer.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 100 })); });
  expect(layer.classList.contains("is-aimed")).toBe(true);
  await draw(false); // Removing the hovered element doesn't dispatch pointerleave.
  expect(layer.isConnected).toBe(false);
  await pointer("pointermove", 110);
  expect(container.querySelector(".simple-timeline-gap.is-hot")).not.toBeNull();
});

it("follows a drag across the stretch it began in", async () => {
  await show();
  await pointer("pointerdown", 100);
  await pointer("pointerup", 500);
  expect(seeks).toEqual([300, 1500]);
  expect(picks).toEqual([1500]);
});

it("lands on the video's first or last moment when a drag goes past the end of a zoomed-in timeline, and shows it there (#681)", async () => {
  // Zoomed to 1:40–1:50: before, the far left of the timeline was as far back as a drag could go.
  await show({ start: 100, end: 110 });
  await zoomed();
  await pointer("pointerdown", 500);
  await pointer("pointermove", -20);
  await act(async () => { await new Promise(requestAnimationFrame); });
  expect(seeks).toEqual([105, 0]);
  await pointer("pointerup", -20);
  expect(picks).toEqual([0]);
  // The view turned to the start at the same scale: the same press now reads 0:05, not 1:45.
  await pointer("pointerdown", 500);
  await pointer("pointerup", 500);
  expect(picks).toEqual([0, 5]);
  // And past the right end, the last moment, with the view at the end.
  await pointer("pointerdown", 500);
  await pointer("pointerup", 1040);
  expect(picks).toEqual([0, 5, 3000]);
  await pointer("pointerdown", 500);
  await pointer("pointerup", 500);
  expect(picks.at(-1)).toBe(2995);
});

it("carries frame-by-frame scrubbing on from the first frame once it is pulled past the start (#681)", async () => {
  const fps = 25;
  await act(async () => root.render(<TimelineScrubber start={0} duration={20} playhead={8} fps={fps} frameAt={() => undefined}
    onScrubStart={() => released} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)} />));
  await pointer("pointerdown", 400, 80);
  await pointer("pointermove", 400, 40);
  await act(async () => { await new Promise(requestAnimationFrame); });
  expect(container.querySelector<HTMLElement>(".scrub-loupe")?.dataset.frame).toBe("200");
  await pointer("pointermove", -5, 40);
  await act(async () => { await new Promise(requestAnimationFrame); });
  expect(seeks.at(-1)).toBe(0);
  // Back inside, it steps on a frame each 10 px from the first frame, not from where the jog began.
  await pointer("pointermove", 15, 40);
  await act(async () => { await new Promise(requestAnimationFrame); });
  expect(seeks.at(-1)).toBe(2 / fps);
  await pointer("pointerup", 15, 40);
  expect(picks).toEqual([2 / fps]);
});

it("goes back to a normal scrub when a frame-by-frame drag comes back down", async () => {
  const fps = 25;
  await act(async () => root.render(<TimelineScrubber start={0} duration={20} playhead={8} fps={fps} frameAt={() => undefined}
    onScrubStart={() => released} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)} />));
  const frame = async () => act(async () => { await new Promise(requestAnimationFrame); });
  await pointer("pointerdown", 400, 80);
  await pointer("pointermove", 400, 40);
  await frame();
  expect(container.querySelector(".scrub-loupe")).not.toBeNull();
  // Still above the line that closes it, a wobble down stays frame by frame.
  await pointer("pointermove", 410, 66);
  await frame();
  expect(container.querySelector(".scrub-loupe")).not.toBeNull();
  expect(seeks.at(-1)).toBe(201 / fps);
  // Back down by where the drag began, the loupe closes and the playhead follows the pointer across the timeline.
  await pointer("pointermove", 600, 76);
  await frame();
  expect(container.querySelector(".scrub-loupe")).toBeNull();
  expect(seeks.at(-1)).toBe(12);
  // Up again, it opens frame by frame from there.
  await pointer("pointermove", 600, 40);
  await frame();
  expect(container.querySelector<HTMLElement>(".scrub-loupe")?.dataset.frame).toBe("300");
  await pointer("pointerup", 600, 40);
  expect(picks).toEqual([12]);
});

it("keeps the zoomed window steady when typing an out-of-view timestamp while still marking in-view timestamps", async () => {
  const render = (times: number[]) => act(async () => root.render(
    <TimelineScrubber duration={3000} playhead={100} frameAt={() => undefined} onSeek={t => seeks.push(t)}
      highlight={{ view: { start: 90, end: 110 } }} typedTimes={times} />));
  await render([]);
  await zoomed();
  await render([500]);
  await zoomed();
  // Typing a timestamp outside the current zoomed view must not pan the timeline away from the playhead.
  expect(container.querySelector(".timeline-message-time")).toBeNull();
  expect(container.querySelector(".timeline-slider")?.getAttribute("aria-valuenow")).toBe("100");
  expect(seeks).toEqual([]);
  // A timestamp inside the current zoomed window still marks cleanly on the ruler.
  await render([102]);
  await zoomed();
  expect(container.querySelector(".timeline-message-time")?.getAttribute("data-time")).toBe("102");
});

it("pulls up from a scrub to jog consecutive frames and commits the release frame once", async () => {
  const range = vi.fn();
  const rate = 24000 / 1001;
  await act(async () => root.render(<TimelineScrubber start={0} duration={20} playhead={0} fps={rate}
    frameAt={time => `/frame/${Math.round(time * rate)}`} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)}
    onRange={range} range={{ start: 12, end: 13 }} onScrubStart={() => released} />));
  const lens = () => container.querySelector<HTMLElement>(".scrub-loupe");
  const frame = Math.round(8 * rate);
  await pointer("pointerdown", 400, 80);
  await pointer("pointermove", 400, 69);
  await act(async () => { await new Promise(requestAnimationFrame); });
  expect(lens()).toBeNull();
  await pointer("pointermove", 400, 40);
  await act(async () => { await new Promise(requestAnimationFrame); });
  expect(lens()?.dataset.frame).toBe(String(frame));
  expect(lens()?.classList.contains("timeline-range-loupe")).toBe(true);
  expect(lens()?.hasAttribute("data-inside")).toBe(false);
  expect(container.querySelector(".timeline-playhead-time")).toBeNull();
  expect(lens()?.querySelector(".timeline-range-loupe-picture.is-now img")?.getAttribute("src")).toBe(`/frame/${frame}`);
  // Magnified centre frame with stepped smaller neighbours on each side, matching the range/edge close-up.
  const picWidth = (f: number) => parseFloat(lens()!.querySelector<HTMLElement>(`.timeline-range-loupe-picture[data-frame="${f}"]`)!.style.width);
  expect(picWidth(frame)).toBeGreaterThan(picWidth(frame + 1));
  expect(picWidth(frame + 1)).toBeGreaterThan(picWidth(frame + 2));
  expect(picWidth(frame - 1)).toBe(picWidth(frame + 1));
  const anchoredAt = lens()!.style.left;
  await pointer("pointermove", 410, 50);
  await act(async () => { await new Promise(requestAnimationFrame); });
  expect(lens()?.dataset.frame).toBe(String(frame + 1));
  expect(lens()?.querySelector(".timeline-range-loupe-picture.is-now img")?.getAttribute("src")).toBe(`/frame/${frame + 1}`);
  expect(picWidth(frame + 1)).toBeGreaterThan(picWidth(frame));
  expect(lens()!.style.left).toBe(anchoredAt);
  expect(seeks.at(-1)).toBeCloseTo((frame + 1) / rate, 8);
  expect(picks).toEqual([]);
  await pointer("pointerup", 420, 40);
  await pointer("lostpointercapture", 420, 40);
  expect(picks).toEqual([(frame + 2) / rate]);
  expect(range).not.toHaveBeenCalled();
  expect(released).toHaveBeenCalledOnce();
  expect(lens()).toBeNull();
  expect(container.querySelector(".timeline-playhead-time")).not.toBeNull();
});

it("says quietly while a drag is held that dragging up steps frame by frame, every time", async () => {
  await act(async () => root.render(<TimelineScrubber start={0} duration={20} playhead={8} fps={25}
    frameAt={() => undefined} onScrubStart={() => released} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)} />));
  const hint = () => container.querySelector<HTMLElement>(".scrub-preview-hint");
  const frame = () => act(async () => { await new Promise(requestAnimationFrame); });
  // Hovering shows the preview without the hint: it is for a drag.
  await pointer("pointermove", 300, 80);
  await frame();
  expect(hint()?.hidden).toBe(true);
  for (let use = 1; use <= 4; use++) {
    await pointer("pointerdown", 400, 80);
    await frame();
    expect(hint()?.hidden).toBe(false);
    expect(hint()?.textContent).toBe("↑ Drag up for frame by frame");
    await pointer("pointermove", 400, 40);
    await frame();
    expect(container.querySelector(".scrub-loupe")).not.toBeNull();
    await pointer("pointerup", 400, 40);
  }
});

it("keeps the final partial frame inside the clip and drops the loupe if capture is lost", async () => {
  const fps = 25;
  await act(async () => root.render(<TimelineScrubber start={10} duration={1.01} playhead={10} fps={fps}
    previewStrip={{ id: "cached-cut", version: "version", fps }} frameAt={() => undefined}
    onScrubStart={() => released} onSeek={t => seeks.push(t)} onSelectTime={t => picks.push(t)} />));
  await pointer("pointerdown", 1000, 65);
  await pointer("pointermove", 1000, 12);
  await act(async () => { await new Promise(requestAnimationFrame); });
  const lens = container.querySelector<HTMLElement>(".scrub-loupe")!;
  expect(lens.dataset.frame).toBe("275");
  const sheet = new URL(lens.querySelector<HTMLImageElement>(".timeline-range-loupe-picture.is-now img")!.src);
  expect(sheet.searchParams.get("frames")!.split(",").at(-1)).toBe("275");
  await pointer("pointermove", 1100, 12);
  await pointer("lostpointercapture", 1100, 12);
  expect(seeks.at(-1)).toBe(11);
  expect(picks).toEqual([]);
  expect(released).toHaveBeenCalledOnce();
  expect(container.querySelector(".scrub-loupe")).toBeNull();
});

it("lets edge handles drag an open cut's start or end edge, shows live word readout, cancels on Esc, and nudges with arrow keys", async () => {
  const onCommit = vi.fn();
  const onBand = vi.fn();
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={20} playhead={5} fps={30} frameAt={() => undefined}
      onSeek={t => seeks.push(t)} onScrubStart={() => released} onBand={onBand}
      highlight={{ key: "cut-1", view: { start: 0, end: 10 }, band: { start: 2, end: 4 }, bandLabel: "Cut · 2.0 s" }}
      cutAdjust={{
        bounds: { minStart: 1, maxStart: 4, minEnd: 2, maxEnd: 6 },
        tone: "cut",
        bandPrefix: "Cut",
        describeEdge: (edge, oldTime, newTime) => ({
          text: edge === "start" && newTime > oldTime ? "Put back “really”" : "Cut “and”",
          tone: newTime > oldTime ? "put-back" : "take-out",
          delta: `${newTime > oldTime ? "+" : "−"}${Math.abs(newTime - oldTime).toFixed(2)} s`,
        }),
        onCommit,
      }} />));
  await zoomed();

  const startHandle = container.querySelector<HTMLButtonElement>('[data-cut-handle="start"]');
  const endHandle = container.querySelector<HTMLButtonElement>('[data-cut-handle="end"]');
  expect(startHandle).not.toBeNull();
  expect(endHandle).not.toBeNull();
  expect(startHandle!.style.left).toBe("20%");
  expect(endHandle!.style.left).toBe("40%");

  // Clicking the middle of the band still plays Before footage via onBand, without touching cutAdjust.
  await act(async () => {
    container.querySelector(".simple-timeline-band")!.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0, isPrimary: true, clientX: 300, bubbles: true }));
  });
  expect(onBand).toHaveBeenCalledWith(3);
  expect(onCommit).not.toHaveBeenCalled();

  // Drag the start handle right from 2.0 s (200 px) to 2.5 s (250 px).
  await act(async () => {
    startHandle!.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 2, button: 0, isPrimary: true, clientX: 200, bubbles: true }));
  });
  await act(async () => {
    document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 2, clientX: 250, bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  const readout = container.querySelector(".timeline-cut-readout");
  expect(readout?.textContent).toContain("Put back “really”");
  expect(readout?.textContent).toContain("+0.50 s");
  expect(container.querySelector(".timeline-cut-origin")).not.toBeNull();
  expect(seeks.at(-1)).toBeCloseTo(2.5, 5);

  await act(async () => {
    document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 2, clientX: 250, bubbles: true }));
  });
  expect(onCommit).toHaveBeenCalledTimes(1);
  expect(onCommit.mock.calls[0]![0]).toEqual({ start: 2.5, end: 4 });
  expect(container.querySelector(".timeline-cut-readout")).toBeNull();

  // Pressing Esc during a drag cancels cleanly without committing.
  await act(async () => {
    endHandle!.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 3, button: 0, isPrimary: true, clientX: 400, bubbles: true }));
  });
  await act(async () => {
    document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 3, clientX: 460, bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  expect(container.querySelector(".timeline-cut-readout")).not.toBeNull();
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(onCommit).toHaveBeenCalledTimes(1);
  expect(container.querySelector(".timeline-cut-readout")).toBeNull();

  // Keyboard arrow keys nudge one frame (or 10 frames with Shift).
  await act(async () => {
    startHandle!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(onCommit).toHaveBeenCalledTimes(2);
  expect(onCommit.mock.calls[1]![0].start).toBeCloseTo(2 + 1 / 30, 5);
  expect(onCommit.mock.calls[1]![0].end).toBe(4);
});

it("keeps an open edit card open when Esc cancels an edge press or drag, and closes it on the next Esc", async () => {
  const closeEdit = vi.fn();
  const onCommit = vi.fn();
  function Harness() {
    useEditCardShortcuts(true, () => {}, closeEdit);
    return (
      <TimelineScrubber start={0} duration={20} playhead={2} fps={30} frameAt={() => undefined}
        onSeek={t => seeks.push(t)} onScrubStart={() => released}
        highlight={{ key: "cut-1", view: { start: 0, end: 10 }, band: { start: 2, end: 4 }, bandLabel: "Cut · 2.0 s" }}
        cutAdjust={{
          bounds: { minStart: 0.5, maxStart: 4, minEnd: 2, maxEnd: 6 },
          tone: "cut",
          bandPrefix: "Cut",
          onCommit,
        }} />
    );
  }
  await act(async () => root.render(<Harness />));
  await zoomed();

  const startHandle = container.querySelector<HTMLButtonElement>('[data-cut-handle="start"]')!;
  const endHandle = container.querySelector<HTMLButtonElement>('[data-cut-handle="end"]')!;

  // Press and hold still (before pointermove or hold timer sets live): Esc cancels without closing the card.
  await act(async () => {
    startHandle.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 4, button: 0, isPrimary: true, clientX: 200, bubbles: true }));
  });
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(closeEdit).not.toHaveBeenCalled();
  expect(onCommit).not.toHaveBeenCalled();

  // Drag an edge handle: Esc cancels the drag and keeps the card open.
  await act(async () => {
    endHandle.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 5, button: 0, isPrimary: true, clientX: 400, bubbles: true }));
  });
  await act(async () => {
    document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 5, clientX: 460, bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  expect(container.querySelector(".timeline-cut-readout")).not.toBeNull();
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(closeEdit).not.toHaveBeenCalled();
  expect(onCommit).not.toHaveBeenCalled();
  expect(container.querySelector(".timeline-cut-readout")).toBeNull();

  // Once no drag is active, the next Esc closes the card.
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(closeEdit).toHaveBeenCalledTimes(1);
});

it("leaves Space to playback after pressing a cut's edge handle", async () => {
  const toggled = vi.fn();
  function WithPlayback() {
    useHotkeys(e => { if (matchesShortcut(e, "playPause")) toggled(); });
    return (
      <TimelineScrubber start={0} duration={20} playhead={5} fps={30} frameAt={() => undefined}
        onSeek={t => seeks.push(t)} onScrubStart={() => released}
        highlight={{ key: "cut-1", view: { start: 0, end: 10 }, band: { start: 2, end: 4 }, bandLabel: "Cut · 2.0 s" }}
        cutAdjust={{ bounds: { minStart: 1, maxStart: 4, minEnd: 2, maxEnd: 6 }, onCommit: () => {} }} />
    );
  }
  await act(async () => root.render(<WithPlayback />));
  await zoomed();

  const startHandle = container.querySelector<HTMLButtonElement>('[data-cut-handle="start"]')!;
  await act(async () => {
    startHandle.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0, isPrimary: true, clientX: 200, bubbles: true }));
    document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 200, bubbles: true }));
  });
  expect(document.activeElement).toBe(startHandle);

  await act(async () => {
    startHandle.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
  });
  expect(toggled).toHaveBeenCalledOnce();
});

it("renders edit-toned edge handles with custom removeLabel when pulling a timed edit closed", async () => {
  const onCommit = vi.fn();
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={20} playhead={1} fps={30} frameAt={() => undefined}
      onSeek={t => seeks.push(t)} onScrubStart={() => released}
      highlight={{ key: "edit-1", view: { start: 0, end: 10 }, band: { start: 1, end: 3 }, bandLabel: "Text · 2.0 s", tone: "kept" }}
      cutAdjust={{
        bounds: { minStart: 0, maxStart: 3, minEnd: 1, maxEnd: 8 },
        tone: "edit",
        bandPrefix: "Text",
        removeLabel: "Remove",
        describeEdge: (_edge, oldTime, newTime, next) => ({
          text: next.end <= next.start ? "Remove text" : newTime > oldTime ? "Ends later" : "Ends earlier",
          tone: next.end <= next.start ? "take-out" : "neutral",
          delta: `${newTime > oldTime ? "+" : "−"}${Math.abs(newTime - oldTime).toFixed(2)} s`,
        }),
        onCommit,
      }} />));
  await zoomed();

  const startHandle = container.querySelector<HTMLButtonElement>('[data-cut-handle="start"]');
  const endHandle = container.querySelector<HTMLButtonElement>('[data-cut-handle="end"]');
  expect(startHandle?.classList.contains("is-edit")).toBe(true);
  expect(endHandle?.classList.contains("is-edit")).toBe(true);
  expect(startHandle?.getAttribute("aria-label")).toContain("Adjust start of edit");
  expect(endHandle?.getAttribute("aria-label")).toContain("Adjust end of edit");

  // Dragging the end edge shorter updates the band label, and pulling it all the way back to start collapses to the cut line with removeLabel.
  await act(async () => {
    endHandle!.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 7, button: 0, isPrimary: true, clientX: 300, bubbles: true }));
  });
  await act(async () => {
    document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 7, clientX: 200, bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  expect(container.querySelector(".simple-timeline-band")?.textContent).toBe("Text · 1.0 s");
  await act(async () => {
    document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 7, clientX: 100, bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  expect(container.querySelector(".simple-timeline-cut")?.textContent).toBe("Remove");
  expect(container.querySelector(".timeline-cut-readout")?.textContent).toContain("Remove text");

  await act(async () => {
    document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 7, clientX: 100, bubbles: true }));
  });
  expect(onCommit).toHaveBeenCalledWith({ start: 1, end: 1 });
});

it("keeps cut edge handles visible at 0% / 100% under float rounding and ignores nearby gaps while hovering a handle", async () => {
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={20} playhead={0} fps={30} frameAt={() => undefined}
      onSeek={t => seeks.push(t)} onScrubStart={() => released} onGap={() => {}}
      gaps={[{ start: 4, end: 6, label: "Cut at 0:04", title: "Cut at 0:04", skipped: true }]}
      highlight={{ key: "cut-edge", view: { start: 0, end: 20 }, band: { start: 0, end: 20 + 1e-12 }, bandLabel: "Cut · 20 s" }}
      cutAdjust={{
        bounds: { minStart: 0, maxStart: 20, minEnd: 0, maxEnd: 20 },
        tone: "cut",
        bandPrefix: "Cut",
        onCommit: () => {},
      }} />));
  await zoomed();

  const startHandle = container.querySelector<HTMLButtonElement>('[data-cut-handle="start"]');
  const endHandle = container.querySelector<HTMLButtonElement>('[data-cut-handle="end"]');
  expect(startHandle?.style.left).toBe("0%");
  expect(endHandle?.style.left).toBe("100%");

  // Hovering a cut handle must not highlight a neighboring cut gap or steal the resize cursor.
  await act(async () => {
    startHandle!.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 250, bubbles: true }));
  });
  expect(container.querySelector(".timeline-slider")?.classList.contains("is-gap-aimed")).toBe(false);
});

it("lands a cut's edge on the cut beside it when dragged near it, or where it would leave a sliver between them", async () => {
  const onCommit = vi.fn();
  const describe = vi.fn((_edge: "start" | "end", _old: number, at: number) => ({ text: at === 1 ? "Joins the cut before" : "Cut", tone: "take-out" as const }));
  // A cut at 0:02–0:04, 100 px a second, the cut before it ending at 0:01: 0.05 s is the least that can be left between
  // them, and less than 0.2 s is a sliver.
  const render = (band: { start: number; end: number }) => act(async () => root.render(
    <TimelineScrubber start={0} duration={20} playhead={2} fps={30} frameAt={() => undefined}
      onSeek={t => seeks.push(t)} onScrubStart={() => released}
      highlight={{ key: "cut-1", view: { start: 0, end: 10 }, band, bandLabel: "Cut · 2.0 s" }}
      cutAdjust={{ bounds: { minStart: 1, maxStart: 4, minEnd: 2, maxEnd: 6 }, meets: { start: { at: 1, short: 1.05, sliver: 1.2 } }, tone: "cut", bandPrefix: "Cut",
        describeEdge: describe, onCommit }} />));
  await render({ start: 2, end: 4 });
  await zoomed();
  const handle = () => container.querySelector<HTMLButtonElement>('[data-cut-handle="start"]')!;
  const move = (x: number) => act(async () => {
    document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 3, clientX: x, bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  await act(async () => { handle().dispatchEvent(new PointerEvent("pointerdown", { pointerId: 3, button: 0, isPrimary: true, clientX: 200, bubbles: true })); });
  // Well short of it, the edge goes where it's dragged.
  await move(130);
  expect(seeks.at(-1)).toBeCloseTo(1.3, 5);
  expect(handle().classList.contains("is-meeting")).toBe(false);
  // Where it would leave less than is worth keeping, it lands on the cut before; within a few pixels of it, too.
  await move(115);
  expect(seeks.at(-1)).toBe(1);
  expect(handle().classList.contains("is-meeting")).toBe(true);
  expect(container.querySelector(".timeline-cut-readout")?.textContent).toContain("Joins the cut before");
  await move(127);
  expect(seeks.at(-1)).toBeCloseTo(38 / 30, 5);
  await move(106);
  expect(seeks.at(-1)).toBe(1);
  // With Shift held it goes where it's dragged, and stops at the least it can leave instead of meeting the cut.
  const shifted = (x: number) => act(async () => {
    document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 3, clientX: x, shiftKey: true, bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  await shifted(115);
  expect(seeks.at(-1)).toBeCloseTo(35 / 30, 5);
  expect(handle().classList.contains("is-meeting")).toBe(false);
  await shifted(100);
  expect(seeks.at(-1)).toBe(1.05);
  // Let go of Shift with the pointer still, and it lands on the cut again.
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  expect(seeks.at(-1)).toBe(1);
  await act(async () => { document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 3, clientX: 100, bubbles: true })); });
  expect(onCommit).toHaveBeenCalledWith({ start: 1, end: 4 });

  // ← from the last place worth keeping meets it as well.
  onCommit.mockClear();
  await render({ start: 1.2, end: 4 });
  await act(async () => { handle().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
  expect(onCommit).toHaveBeenCalledWith({ start: 1, end: 4 });
});

it("opens another cut's edit on a click in its footage, whether or not the playing side skips it, and still scrubs on a drag", async () => {
  const opened: string[] = [], heard: string[] = [];
  const gap = (start: number, label: string, skipped: boolean, open = true): TimelineGap =>
    ({ start, end: start + 1, label, title: label, skipped, ...(open && { open: () => opened.push(label) }) });
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={20} playhead={5} fps={30} frameAt={() => undefined}
      onSeek={t => seeks.push(t)} onScrubStart={() => released} onGap={g => heard.push(g.label)}
      highlight={{ key: "cut-1", view: { start: 0, end: 10 }, band: { start: 5, end: 6 }, bandLabel: "Cut · 1.0 s" }}
      gaps={[gap(1, "Skipped", true), gap(3, "Played", false), gap(7, "Unknown", true, false)]} />));
  await zoomed();
  const click = async (x: number) => { await pointer("pointerdown", x); await pointer("pointerup", x); };
  await click(150);
  await click(350);
  expect(opened).toEqual(["Skipped", "Played"]);
  expect(heard).toEqual([]);
  // Footage no edit is known for still plays in Before.
  await click(750);
  expect(heard).toEqual(["Unknown"]);
  // A drag that starts on one scrubs instead.
  seeks.length = 0;
  await pointer("pointerdown", 150);
  await pointer("pointermove", 190);
  await pointer("pointerup", 190);
  expect(opened).toEqual(["Skipped", "Played"]);
  expect(seeks.at(-1)).toBeCloseTo(1.9, 5);
});

it("scrubs from a cut's grey footage against the stretch the timeline shows, when pressed while it zooms", async () => {
  // Frames run when the test says, a few milliseconds of the zoom at a time.
  let now = 0, id = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { frames.set(++id, fn); return id; });
  vi.stubGlobal("cancelAnimationFrame", (token: number) => frames.delete(token));
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  const advance = (ms: number) => act(async () => {
    now += ms;
    const due = [...frames.values()];
    frames.clear();
    due.forEach(fn => fn(now));
  });
  const gaps: TimelineGap[] = [{ start: 5, end: 7, label: "Cut at 0:05", title: "Cut at 0:05", skipped: false, open: () => {} }];
  const at = (key: string, view: { start: number; end: number }) => act(async () => root.render(
    <TimelineScrubber start={0} duration={20} playhead={5} fps={30} frameAt={() => undefined}
      onSeek={t => seeks.push(t)} onScrubStart={() => released} onGap={() => {}}
      highlight={{ key, view, band: { start: view.start + 4, end: view.start + 5 }, bandLabel: "Cut · 1.0 s" }} gaps={gaps} />));
  const ruler = () => [...container.querySelectorAll(".ruler-major > span")].map(e => e.textContent);
  await at("cut-1", { start: 0, end: 10 });
  expect(ruler()[0]).toBe("0:00");
  // The next edit opens, and the timeline sets off towards it. The grey footage is pressed on the way and dragged.
  await at("cut-2", { start: 10, end: 20 });
  await advance(16);
  // Pressed in the middle of the grey footage, where it is drawn this moment.
  const gap = container.querySelector<HTMLElement>(".simple-timeline-gap")!;
  await pointer("pointerdown", (parseFloat(gap.style.left) + parseFloat(gap.style.width) / 2) * 10);
  const shown = ruler();
  for (let i = 0; i < 40; i++) await advance(16);
  expect(ruler()).toEqual(shown);
  seeks.length = 0;
  await pointer("pointermove", 190);
  await pointer("pointerup", 190);
  // The view stopped where the press found it, so the playhead lands under the pointer on what is drawn there: where
  // a plain press at that spot puts it.
  expect(ruler()).toEqual(shown);
  const dragged = seeks.at(-1)!;
  await pointer("pointerdown", 190);
  await pointer("pointerup", 190);
  expect(seeks.at(-1)).toBeCloseTo(dragged, 5);
});

/** An open cut's band, at `start` for a second, zoomed to as `focusAround` does: five seconds either side. */
const openCut = (start: number, duration = 3000, playhead = start - 2) => act(async () => root.render(
  <TimelineScrubber start={0} duration={duration} playhead={playhead} frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released}
    highlight={{ key: "cut-1", view: { start: start - 5, end: start + 6 }, band: { start, end: start + 1 }, bandLabel: "Cut · 1.0 s" }} />));
const band = () => container.querySelector<HTMLElement>(".simple-timeline-band");
const bandLeft = () => Math.round(parseFloat(band()!.style.left) * 100) / 100;

it("zooms to an open cut's band again when the timeline is built again for a version where the cut sits elsewhere (#686)", async () => {
  // The cut opens at 1:40 on the version before it, zoomed to 1:35–1:46.
  await openCut(100);
  await zoomed();
  expect(bandLeft()).toBeCloseTo(45.45, 1);
  // The version it is shown on changes under it (a pass saves its next batch, a call goes onto the version that still
  // has the footage round it): the timeline is built again, and the same cut now sits at 5:00. The zoom it carried
  // over showed 1:35–1:46, where the band isn't, and the cut on the card had nothing on the timeline.
  await openCut(300, 3100);
  await zoomed();
  expect(band()).not.toBeNull();
  expect(bandLeft()).toBeCloseTo(45.45, 1);
});

it("zooms to an open cut's band again when it moves out of view on the same timeline (#686)", async () => {
  await openCut(100);
  await zoomed();
  // The same cut, placed again on the same version (its one-cut preview arrived, or its revision landed elsewhere),
  // before its listen has moved the playhead there.
  await openCut(300, 3000, 98);
  await zoomed();
  expect(band()).not.toBeNull();
  expect(bandLeft()).toBeCloseTo(45.45, 1);
});

it("keeps the zoom it had when the timeline is built again and the open cut's band is still in view", async () => {
  await openCut(100);
  await zoomed();
  // A new version under the same cut, which moved a little: the zoom stays as the editor had it, and the band moves in it.
  await openCut(101, 3100);
  await zoomed();
  expect(bandLeft()).toBeCloseTo(54.55, 1);
});

/** A timed edit open on the timeline with its edge handles, 100 px a second. `duration` stands for the working cut: a new one builds the timeline again. */
const timedEditOn = (band: { start: number; end: number }, duration: number, cutAdjust: Partial<import("./TimelineScrubber").CutAdjustOptions> & { onCommit(next: { start: number; end: number }): void }, key = "edit-1") =>
  <TimelineScrubber start={0} duration={duration} playhead={1} fps={30} frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released}
    highlight={{ key, view: { start: 0, end: 10 }, band, bandLabel: "Text · 2.0 s", tone: "kept" }}
    cutAdjust={{ bounds: { minStart: 0, maxStart: band.end, minEnd: band.start, maxEnd: 8 }, tone: "edit", bandPrefix: "Text", ...cutAdjust }} />;
const timedEdit = (...shown: Parameters<typeof timedEditOn>) => act(async () => root.render(timedEditOn(...shown)));
const edge = (which: "start" | "end") => container.querySelector<HTMLButtonElement>(`[data-cut-handle="${which}"]`)!;
/** → pressed with the keyboard wherever it is: on the handle when it has the keys, else on the page, where it is the player's. */
const pressRight = async () => {
  const key = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
  const target = document.activeElement?.isConnected ? document.activeElement : document.body;
  await act(async () => { target.dispatchEvent(key); });
  return key;
};

it("gives a nudged edge its keys back when its move lands and the timeline is built again", async () => {
  const onCommit = vi.fn();
  await timedEdit({ start: 1, end: 3 }, 20, { onCommit });
  await zoomed();
  edge("start").focus();
  await pressRight();
  expect(onCommit).toHaveBeenCalledTimes(1);
  expect(onCommit.mock.calls[0]![0].start).toBeCloseTo(1 + 1 / 30, 5);

  // The move is saved as a new working cut. The timeline is built again for it, with the edit where it now starts:
  // the handle that had the keys went with the old timeline, and the next → skipped the video a second instead.
  const was = edge("start");
  await timedEdit({ start: 1 + 1 / 30, end: 3 }, 20.5, { onCommit });
  expect(edge("start")).not.toBe(was);
  expect(document.activeElement).toBe(edge("start"));
  await pressRight();
  expect(onCommit).toHaveBeenCalledTimes(2);
  expect(onCommit.mock.calls[1]![0].start).toBeCloseTo(1 + 2 / 30, 5);

  // Built again while the edit is read on the new working cut and has no handles for a moment: they take the keys as they come back.
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={21} playhead={1} fps={30} frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released}
      highlight={{ key: "edit-1", view: { start: 0, end: 10 }, band: { start: 1 + 2 / 30, end: 3 }, bandLabel: "Text · 2.0 s", tone: "kept" }} />));
  expect(container.querySelector("[data-cut-handle]")).toBeNull();
  await timedEdit({ start: 1 + 2 / 30, end: 3 }, 21, { onCommit });
  expect(document.activeElement).toBe(edge("start"));
});

it("leaves the keys where the editor put them when a nudged edge's timeline is built again", async () => {
  const onCommit = vi.fn();
  await timedEdit({ start: 1, end: 3 }, 20, { onCommit });
  await zoomed();

  // The editor moved the keyboard off the handle before the move landed: it stays off.
  edge("start").focus();
  await pressRight();
  await act(async () => { edge("start").blur(); });
  await timedEdit({ start: 1 + 1 / 30, end: 3 }, 20.5, { onCommit });
  expect(document.activeElement).not.toBe(edge("start"));

  // Another edit opened meanwhile: its edge isn't the one that was nudged.
  edge("end").focus();
  await pressRight();
  expect(onCommit).toHaveBeenCalledTimes(2);
  await timedEdit({ start: 5, end: 7 }, 21, { onCommit }, "edit-2");
  expect(document.activeElement).not.toBe(edge("end"));

  // An edge that was only pressed, never moved by keys, doesn't take them either.
  edge("start").focus();
  await timedEdit({ start: 5, end: 7 }, 21.5, { onCommit }, "edit-2");
  expect(document.activeElement).not.toBe(edge("start"));

  // The timeline drawn again in the very moment the editor takes the keys off a nudged handle finds them with nobody.
  // The handle is still standing there, so they weren't lost with it, and it leaves them be.
  edge("start").focus();
  await pressRight();
  act(() => {
    edge("start").blur();
    root.render(timedEditOn({ start: 5, end: 7 }, 21.5, { onCommit }, "edit-2"));
  });
  expect(document.activeElement).not.toBe(edge("start"));
  await timedEdit({ start: 5, end: 7 }, 22, { onCommit }, "edit-2");
  expect(document.activeElement).not.toBe(edge("start"));
});

it("holds an open edit's edges still while its last move is being saved, and keeps ← → from the player meanwhile", async () => {
  let saving = true;
  const onCommit = vi.fn();
  const pageKeys = vi.fn();
  window.addEventListener("keydown", pageKeys);
  try {
    await timedEdit({ start: 1, end: 3 }, 20, { onCommit, busy: () => saving });
    await zoomed();
    const drag = async (which: "start" | "end", from: number, to: number) => {
      await act(async () => { edge(which).dispatchEvent(new PointerEvent("pointerdown", { pointerId: 4, button: 0, isPrimary: true, clientX: from, bubbles: true })); });
      await act(async () => {
        document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 4, clientX: to, bubbles: true }));
        await new Promise(requestAnimationFrame);
      });
      await act(async () => { document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 4, clientX: to, bubbles: true })); });
    };

    // A drag begun now would start from where the band was before the move being saved, and land on top of it.
    await drag("end", 300, 400);
    expect(onCommit).not.toHaveBeenCalled();
    expect(container.querySelector(".timeline-cut-readout")).toBeNull();
    // The press is the handle's all the same: it doesn't scrub the playhead or start the video.
    expect(seeks).toEqual([]);
    expect(released).not.toHaveBeenCalled();

    // A nudge waits too, and its key stays the handle's: on the page it would skip the video a second.
    edge("start").focus();
    const held = await pressRight();
    expect(onCommit).not.toHaveBeenCalled();
    expect(held.defaultPrevented).toBe(true);
    expect(pageKeys).not.toHaveBeenCalled();

    // Once the band shows the move, its edges move again.
    saving = false;
    await pressRight();
    expect(onCommit).toHaveBeenCalledTimes(1);
    await drag("end", 300, 400);
    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onCommit.mock.calls[1]![0]).toEqual({ start: 1, end: 4 });
  } finally {
    window.removeEventListener("keydown", pageKeys);
  }
});

it("restores a timeline's scale and scroll after reopening, keeps other versions separate and remembers Fit", async () => {
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  const showVersion = (subject: string, duration = 600) => act(async () => root.render(
    <TimelineScrubber subjectKey={subject} duration={duration} playhead={450} fps={30}
      activeShortcuts frameAt={() => undefined} onSeek={t => seeks.push(t)} />,
  ));
  const zoom = () => container.querySelector<HTMLInputElement>(".timeline-zoom-slider")!.value;
  const labels = () => [...container.querySelectorAll(".ruler-major > span")].map(el => el.textContent);
  const pressKey = (key: string) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });

  await showVersion("main");
  await pressKey("+");
  await pressKey("+");
  const saved = { level: zoom(), labels: labels() };
  expect(Number(saved.level)).toBeGreaterThan(0);
  expect(saved.labels.length).toBeGreaterThan(0);
  await act(async () => root.render(null));
  await showVersion("other");
  expect(zoom()).toBe("0");
  await showVersion("main", 0); // The length arrives later, without erasing the saved view.
  await showVersion("main");
  expect({ level: zoom(), labels: labels() }).toEqual(saved);
  await pressKey("0");
  await act(async () => root.render(null));
  await showVersion("main");
  expect(zoom()).toBe("0");
});

it("flushes a zoom before a gesture settles and ignores corrupt views on restart", async () => {
  const render = () => act(async () => root.render(
    <TimelineScrubber subjectKey="main" duration={600} playhead={100} fps={30}
      activeShortcuts frameAt={() => undefined} onSeek={t => seeks.push(t)} />,
  ));
  const zoom = () => container.querySelector<HTMLInputElement>(".timeline-zoom-slider")!;
  await render();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(zoom(), "80");
    zoom().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const value = zoom().value;
  expect(Number(value)).toBeGreaterThan(0);
  flushSaves(true);
  const key = localStorage.key(0)!;
  expect(JSON.parse(localStorage.getItem(key)!).span).toBeLessThan(600);
  await act(async () => root.render(null));
  await render();
  expect(zoom().value).toBe(value);
  for (const bad of ["{", '{"from":"200","span":30}', '{"from":300,"span":-1}']) {
    await act(async () => root.render(null));
    localStorage.setItem(key, bad);
    await render();
    expect(zoom().value).toBe("0");
  }
});

it("resets carried zoom when subjectKey changes across video versions", async () => {
  await act(async () => root.render(
    <TimelineScrubber subjectKey="prj:main" start={0} duration={600} playhead={300} fps={30}
      activeShortcuts frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released} />,
  ));
  const zoomSlider = () => container.querySelector<HTMLInputElement>(".timeline-zoom-slider")!;
  expect(zoomSlider().value).toBe("0");

  // Zoom in on Main so the scrubber holds a zoomed-in view.
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }));
  });
  await zoomed();
  expect(Number(zoomSlider().value)).toBeGreaterThan(0);

  // Staying on the same version (same subjectKey) carries the zoomed stretch across an edit.
  await act(async () => root.render(
    <TimelineScrubber subjectKey="prj:main" start={0} duration={598} playhead={300} fps={30}
      activeShortcuts frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released} />,
  ));
  expect(Number(zoomSlider().value)).toBeGreaterThan(0);

  // Switching to a short version with a different subjectKey starts fitted to the whole short instead of carrying Main's zoom.
  await act(async () => root.render(
    <TimelineScrubber subjectKey="prj:short 1" start={0} duration={55} playhead={0} fps={30}
      activeShortcuts frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released} />,
  ));
  expect(zoomSlider().value).toBe("0");
  expect(zoomSlider().getAttribute("aria-valuetext")).toBe("Showing the whole video");
});

it("keeps the current timeline zoom and scroll steady when entering or clearing a keepView highlight", async () => {
  await act(async () => root.render(
    <TimelineScrubber subjectKey="prj:main" start={0} duration={300} playhead={120} fps={30}
      activeShortcuts frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released} />,
  ));
  const zoomSlider = () => container.querySelector<HTMLInputElement>(".timeline-zoom-slider")!;
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }));
  });
  await zoomed();
  const zoomBefore = zoomSlider().value;
  const viewTextBefore = zoomSlider().getAttribute("aria-valuetext");
  expect(Number(zoomBefore)).toBeGreaterThan(0);

  // Entering a keepView highlight renders the band without re-zooming or panning the timeline.
  await act(async () => root.render(
    <TimelineScrubber subjectKey="prj:main" start={0} duration={300} playhead={120} fps={30}
      activeShortcuts frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released}
      highlight={{ key: "spot:tsk_1:1", view: { start: 114, end: 125 }, band: { start: 119, end: 120 }, bandLabel: "Working · 1.0 s", tone: "kept", undecided: true, keepView: true }} />,
  ));
  await zoomed();
  expect(container.querySelector(".simple-timeline-band.is-kept.is-proposed")).not.toBeNull();
  expect(zoomSlider().value).toBe(zoomBefore);
  expect(zoomSlider().getAttribute("aria-valuetext")).toBe(viewTextBefore);

  // Clearing a keepView highlight also leaves the timeline zoom where the editor had it.
  await act(async () => root.render(
    <TimelineScrubber subjectKey="prj:main" start={0} duration={300} playhead={120} fps={30}
      activeShortcuts frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released} />,
  ));
  await zoomed();
  expect(container.querySelector(".simple-timeline-band")).toBeNull();
  expect(zoomSlider().value).toBe(zoomBefore);
  expect(zoomSlider().getAttribute("aria-valuetext")).toBe(viewTextBefore);
});

it("keeps the zoomed view steady when closing or rejecting an edit (both in place and across a new version)", async () => {
  const render = (duration: number, highlight?: { key: string; view: { start: number; end: number }; band: { start: number; end: number }; bandLabel: string }) =>
    act(async () => root.render(
      <TimelineScrubber subjectKey="prj:main" start={0} duration={duration} playhead={120} fps={30}
        activeShortcuts frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released} highlight={highlight} />,
    ));
  const zoomSlider = () => container.querySelector<HTMLInputElement>(".timeline-zoom-slider")!;
  await render(300, { key: "edit-1", view: { start: 115, end: 126 }, band: { start: 119, end: 121 }, bandLabel: "Edit" });
  await zoomed();
  const zoomedVal = zoomSlider().value;
  expect(Number(zoomedVal)).toBeGreaterThan(0);

  // Closing the edit in place (Esc) keeps the zoomed view instead of snapping out to 300 s.
  await render(300, undefined);
  await zoomed();
  expect(zoomSlider().value).toBe(zoomedVal);
  expect(zoomSlider().getAttribute("aria-valuetext")).not.toBe("Showing the whole video");

  // Re-opening and then rejecting (which both clears the highlight AND rebuilds Scrubber on a new version/duration) keeps the zoom too.
  await render(300, { key: "edit-1", view: { start: 115, end: 126 }, band: { start: 119, end: 121 }, bandLabel: "Edit" });
  await zoomed();
  await render(302, undefined);
  await zoomed();
  expect(Number(zoomSlider().value)).toBeGreaterThan(0);
  expect(zoomSlider().getAttribute("aria-valuetext")).not.toBe("Showing the whole video");
});

it("shows working-video times on the ruler, clock, playhead, and cut handles when a displayClock maps an earlier timeline", async () => {
  // 20s cut earlier (20..40) and a 14s cut at working 1:53 (before 133..147) on a 300s recording -> working 266s (4:26).
  const base = emptyTimeline("prj_1");
  const before = {
    ...base,
    version: "v_before",
    tracks: [
      { ...base.tracks[0]!, clips: [makeMediaClip("med_1", 0, 300, 0, { id: "v1" })] },
      { ...base.tracks[1]!, clips: [makeMediaClip("med_1", 0, 300, 0, { id: "a1" })] },
    ],
  };
  const working = {
    ...applyOps(before, [
      { op: "rippleDelete", start: 133, end: 147 },
      { op: "rippleDelete", start: 20, end: 40 },
    ]),
    version: "v_head",
  };
  const displayClock = buildDisplayClock(before, working, 30)!;

  // View [122..154] (32s) shows kept footage [122..133] (working 1:42..1:53), the 14s cut [133..147] (working 1:53),
  // and kept footage [147..154] (working 1:53..2:00). Playhead is at 132 (working 1:52).
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={300} playhead={132} fps={30} displayClock={displayClock}
      frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released}
      highlight={{ key: "cut-153", view: { start: 122, end: 154 }, band: { start: 133, end: 147 }, bandLabel: "Cut · 14 s" }}
      cutAdjust={{ bounds: { minStart: 128, maxStart: 147, minEnd: 133, maxEnd: 152 }, onCommit: () => {} }} />,
  ));

  const rulerLabels = () => [...container.querySelectorAll(".ruler-major > span")].map(el => el.textContent);
  // Ruler shows working times around 1:53 (never 2:10 / 2:15 / 2:20 from the earlier before-cut timeline)
  expect(rulerLabels()).toContain("1:45");
  expect(rulerLabels()).toContain("1:50");
  expect(rulerLabels()).toContain("1:55");
  expect(rulerLabels().some(t => t === "2:10" || t === "2:15" || t === "2:20")).toBe(false);
  // Transport clock and playhead stamp match working time (1:52 / 4:26, not 2:12 / 5:00)
  expect(container.querySelector(".timeline-clock")?.textContent).toBe("1:52 / 4:26");
  expect(container.querySelector(".timeline-playhead-label")?.textContent).toBe("1:52.000");
  // Cut handles announce the working join time (1:53.000), not 2:13.000 / 2:27.000
  expect(container.querySelector('[data-cut-handle="start"]')?.getAttribute("aria-label")).toContain("1:53.000");
  expect(container.querySelector('[data-cut-handle="end"]')?.getAttribute("aria-label")).toContain("1:53.000");

  // Playhead moved 4.2s inside the 14s cut (view 137.2): anchored to 1:53 with a +0:04 offset
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={300} playhead={137.2} fps={30} displayClock={displayClock}
      frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released}
      highlight={{ key: "cut-153", view: { start: 122, end: 154 }, band: { start: 133, end: 147 }, bandLabel: "Cut · 14 s" }} />,
  ));
  expect(container.querySelector(".timeline-clock")?.textContent).toBe("1:53 +0:04 / 4:26");
  expect(container.querySelector(".timeline-playhead-label")?.textContent).toBe("1:53 +0:04.200");
});

it("does not emit duplicate ruler labels when a tick lands directly on a cut join, and places 0:00 after an opening cut", async () => {
  const base = emptyTimeline("prj_1");
  const before = {
    ...base,
    version: "v_before",
    tracks: [
      { ...base.tracks[0]!, clips: [makeMediaClip("med_1", 0, 120, 0, { id: "v1" })] },
      { ...base.tracks[1]!, clips: [makeMediaClip("med_1", 0, 120, 0, { id: "a1" })] },
    ],
  };
  // Opening cut [0..10] (working 0:00 starts at view 10) and interior cut [25..40] (sits right on working 0:15!)
  const working = {
    ...applyOps(before, [
      { op: "rippleDelete", start: 25, end: 40 },
      { op: "rippleDelete", start: 0, end: 10 },
    ]),
    version: "v_head",
  };
  const displayClock = buildDisplayClock(before, working, 30)!;

  // With 1000px width and 50s view, ruler step is 5s (50 / floor(1000/90) = 4.54 <= 5), so 0:15 lands directly on the join.
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={120} playhead={10} fps={30} displayClock={displayClock}
      frameAt={() => undefined} onSeek={t => seeks.push(t)} onScrubStart={() => released}
      highlight={{ key: "cut-join", view: { start: 0, end: 50 }, band: { start: 25, end: 40 }, bandLabel: "Cut · 15 s" }} />,
  ));

  const ticks = [...container.querySelectorAll<HTMLElement>(".ruler-major")].map(el => ({
    label: el.querySelector("span")?.textContent ?? "",
    left: parseFloat(el.style.left),
  }));
  const labels = ticks.map(t => t.label);
  // 0:00 sits at view 10 (10/50 = 20%), where the edited video starts
  const zero = ticks.find(t => t.label === "0:00")!;
  expect(zero).toBeDefined();
  expect(zero.left).toBeCloseTo(10 / 50 * 100, 1);
  // 0:15 lands exactly on the [25..40] cut join -> emitted once at the cut's start edge (25/50 = 50%), never twice
  const fifteen = ticks.filter(t => t.label === "0:15");
  expect(fifteen).toHaveLength(1);
  expect(fifteen[0]!.left).toBeCloseTo(25 / 50 * 100, 1);
  // 0:20 sits 5s after the cut ends (45/50 = 90%)
  const twenty = ticks.find(t => t.label === "0:20")!;
  expect(twenty).toBeDefined();
  expect(twenty.left).toBeCloseTo(45 / 50 * 100, 1);
  // No duplicate labels anywhere on the ruler
  expect(new Set(labels).size).toBe(labels.length);
});

it("places descending ruler ticks over reversed footage and labels the incoming shot at its first frame", async () => {
  const base = emptyTimeline("prj_1");
  const before = { ...base, version: "before", tracks: [{ ...base.tracks[0]!, clips: [makeMediaClip("med", 0, 20, 0)] }] };
  const tickAt = (percent: number) => [...container.querySelectorAll<HTMLElement>(".ruler-major")]
    .find(tick => Math.abs(parseFloat(tick.style.left) - percent) < 0.0001)?.textContent;
  const render = (clips: ReturnType<typeof makeMediaClip>[]) => {
    const working = { ...base, version: "after", tracks: [{ ...base.tracks[0]!, clips }] };
    const displayClock = buildDisplayClock(before, working, 30);
    return act(async () => root.render(<TimelineRuler start={0} duration={20} width={1800} endInset={0} displayClock={displayClock} />));
  };
  await render([makeMediaClip("med", 0, 10, 0, { reverse: true }), makeMediaClip("med", 10, 20, 10)]);
  expect([tickAt(0), tickAt(10), tickAt(40), tickAt(50)]).toEqual(["0:10", "0:08", "0:02", "0:10"]);
  await render([makeMediaClip("med", 10, 20, 0), makeMediaClip("med", 0, 10, 10)]);
  expect([tickAt(45), tickAt(50), tickAt(55)]).toEqual(["0:19", "0:00", "0:01"]);
});

it("keeps the editor's keys on the same control through a live save without taking them from another field", async () => {
  const draw = (duration: number, subjectKey = "same") => act(async () => root.render(
    <TimelineScrubber duration={duration} subjectKey={subjectKey} frameAt={() => undefined}
      onSeek={t => seeks.push(t)} activity={[{ kind: "cut", start: 10, end: 12, id: "join", landedAt: Date.now() }]} />));
  const slider = () => container.querySelector<HTMLElement>(".timeline-slider")!;
  const zoom = () => container.querySelector<HTMLInputElement>(".timeline-zoom-slider")!;
  await draw(60);
  slider().focus();
  await draw(58);
  expect(document.activeElement).toBe(slider());
  zoom().focus();
  await draw(56);
  expect(document.activeElement).toBe(zoom());
  const text = document.createElement("textarea");
  container.before(text);
  try {
    text.focus();
    await draw(55);
    expect(document.activeElement).toBe(text);
    slider().focus();
    await draw(54, "another");
    expect(document.activeElement).not.toBe(slider());
    expect(seeks).toEqual([]);
  } finally { text.remove(); }
});

it("returns the keys after a zoom drag even if it ends outside the slider or is cancelled", async () => {
  await show();
  const zoom = container.querySelector<HTMLInputElement>(".timeline-zoom-slider")!;
  for (const type of ["pointerup", "pointercancel", "blur"]) {
    await act(async () => {
      zoom.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 5, button: 0 }));
      zoom.focus();
    });
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 6 }));
      expect(document.activeElement).toBe(zoom);
      window.dispatchEvent(type === "blur" ? new Event("blur") : new PointerEvent(type, { pointerId: 5 }));
    });
    expect(document.activeElement).not.toBe(zoom);
  }
  expect(seeks).toEqual([]);
});

it("keeps a held zoom thumb through a live save while the timeline receives the new duration", async () => {
  const draw = (duration: number) => act(async () => root.render(
    <TimelineScrubber duration={duration} subjectKey="same" frameAt={() => undefined} onSeek={t => seeks.push(t)}
      activity={[{ kind: "working", start: 10, end: 12, id: "working" }]} />));
  const slider = () => container.querySelector<HTMLInputElement>(".timeline-zoom-slider")!;
  await draw(60);
  const held = slider();
  await act(async () => {
    held.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 5, button: 0 }));
    held.focus();
  });
  await draw(54);
  expect(slider()).toBe(held);
  expect(container.querySelector(".timeline-clock")?.textContent).toContain("0:54");
  const tick = (label: string) => [...container.querySelectorAll<HTMLElement>(".ruler-major")].find(t => t.textContent === label)!;
  expect(parseFloat(tick("0:05").style.left)).toBeCloseTo(500 / 54);
  await draw(72);
  expect(parseFloat(tick("0:10").style.left)).toBeCloseTo(1000 / 72);
  expect(slider().value).toBe("0");
  expect(container.querySelector("[data-cue]")).toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(held, "80");
    held.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const level = held.value;
  expect(Number(level)).toBeGreaterThan(0);
  await act(async () => { window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 5 })); });
  expect(slider().value).toBe(level);
  expect(document.activeElement).not.toBe(slider());
  expect(seeks).toEqual([]);
});
