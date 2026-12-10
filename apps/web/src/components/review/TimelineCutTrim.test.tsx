// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MediaAsset } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { pauseForScrub, player } from "../../lib/player";
import { resetShortcutsStore, useShortcutsStore } from "../../stores/shortcuts";
import { usePlayerStore } from "../../stores/player";
import { CUT_PRECISE_DOWN_PX, CUT_PRECISE_UP_PX } from "./TimelineCutTrim";
import { HOLD_MS, LOUPE_PX_PER_FRAME } from "./TimelineRange";
import { TimelineScrubber } from "./TimelineScrubber";

const FPS = 30;
let root: Root;
let container: HTMLDivElement;
let video: HTMLVideoElement;
let endAudition: (() => void) | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
  usePlayerStore.setState({ time: 0, duration: 20, playing: false, rate: 1, speedUpRate: 1.5, scrubGesture: undefined });
  video = document.createElement("video");
  document.body.append(video);
  player.attach(video);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1000 });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    left: 0, top: 0, right: 1000, bottom: 40, width: 1000, height: 40, x: 0, y: 0, toJSON() {},
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetShortcutsStore();
  endAudition?.();
  endAudition = undefined;
  player.detach();
  video.remove();
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const reach = (time: number) => {
  video.currentTime = time;
  video.dispatchEvent(new Event("timeupdate"));
};

/** Play an open cut's audition through its join until it stops at its end. */
function finishAudition() {
  endAudition?.();
  endAudition = player.audition({ start: 1, end: 5, skips: [{ start: 2, end: 4, removed: true }] }, FPS);
  reach(1.9);
  reach(1.99);
  reach(4.9);
  reach(5.02);
  expect(video.paused).toBe(true);
  expect(usePlayerStore.getState().playing).toBe(false);
}

const audibleClip = (id: string): MediaAsset => ({
  id,
  kind: "video",
  name: `${id}.mp4`,
  path: `${id}.mp4`,
  hash: id,
  duration: 20,
  status: "ready",
  hasAudio: true,
});

async function mountCut(
  onCommit: (next: { start: number; end: number }) => void = () => {},
  options?: { withAudio?: boolean },
) {
  const source = options?.withAudio ? audibleClip("cut_trim_audio") : undefined;
  await act(async () => root.render(
    <TimelineScrubber
      start={0}
      duration={20}
      playhead={5}
      fps={FPS}
      waveform={source ? { source, media: [source] } : undefined}
      frameAt={() => undefined}
      onSeek={t => player.seek(t, true)}
      onScrubStart={pauseForScrub}
      highlight={{ key: "cut-1", view: { start: 0, end: 10 }, band: { start: 2, end: 4 }, bandLabel: "Cut · 2.0 s" }}
      cutAdjust={{
        bounds: { minStart: 1, maxStart: 4, minEnd: 2, maxEnd: 6 },
        tone: "cut",
        bandPrefix: "Cut",
        describeEdge: (_edge, oldTime, newTime) => ({
          text: newTime > oldTime ? "Put back “really”" : "Cut “and”",
          tone: newTime > oldTime ? "put-back" : "take-out",
          delta: `${newTime > oldTime ? "+" : "−"}${Math.abs(newTime - oldTime).toFixed(2)} s`,
        }),
        onCommit,
      }}
    />,
  ));
  return container.querySelector<HTMLButtonElement>('[data-cut-handle="start"]')!;
}

const down = (el: Element, id: number, x: number, y = 70) => act(async () => {
  el.dispatchEvent(new PointerEvent("pointerdown", { pointerId: id, button: 0, isPrimary: true, clientX: x, clientY: y, bubbles: true }));
});
const move = (id: number, x: number, y = 70) => act(async () => {
  document.dispatchEvent(new PointerEvent("pointermove", { pointerId: id, clientX: x, clientY: y, bubbles: true }));
  await new Promise(requestAnimationFrame);
});
const up = (id: number, x: number, y = 70) => act(async () => {
  document.dispatchEvent(new PointerEvent("pointerup", { pointerId: id, clientX: x, clientY: y, bubbles: true }));
});
const esc = () => act(async () => {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
});

it.each<{
  name: string;
  gesture: (start: HTMLButtonElement) => Promise<void>;
  committed: boolean;
}>([
  {
    name: "clicking a handle without moving",
    gesture: async start => { await down(start, 1, 200); await up(1, 200); },
    committed: false,
  },
  {
    name: "cancelling an edge drag with Esc",
    gesture: async start => { await down(start, 1, 200); await move(1, 260); await esc(); },
    committed: false,
  },
  {
    name: "dragging up for the frame close-up then releasing without moving horizontally",
    gesture: async start => {
      await down(start, 1, 200, 70);
      await move(1, 200, 70 - CUT_PRECISE_UP_PX - 6);
      expect(container.querySelector(".timeline-range-loupe")).not.toBeNull();
      await up(1, 200, 70 - CUT_PRECISE_UP_PX - 6);
    },
    committed: false,
  },
  {
    name: "dragging and releasing to commit",
    gesture: async start => { await down(start, 1, 200); await move(1, 250); await up(1, 250); },
    committed: true,
  },
])("keeps the video paused after $name once its audition stops", async ({ gesture, committed }) => {
  let pausedAtCommit: boolean | undefined;
  const onCommit = vi.fn(() => { pausedAtCommit = video.paused; });
  const start = await mountCut(onCommit);
  finishAudition();

  await gesture(start);

  if (committed) {
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(pausedAtCommit).toBe(true);
  } else {
    expect(onCommit).not.toHaveBeenCalled();
  }
  expect(video.paused).toBe(true);
});

it("still plays on after cancelling an edge drag started while the video was playing", async () => {
  const start = await mountCut();
  finishAudition();
  player.play();
  expect(video.paused).toBe(false);

  await down(start, 1, 200);
  await move(1, 260);
  expect(video.paused).toBe(true);
  await esc();
  expect(video.paused).toBe(false);
});

/** An open cut at 2–4 s, 100 px a second, whose start can go back to 1 s, where `stop` says what is there. */
async function mountStopped(cutAdjust: Partial<import("./TimelineCutTrim").CutAdjustOptions> = {}) {
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={20} playhead={5} fps={FPS} frameAt={() => undefined} onSeek={t => player.seek(t, true)}
      onScrubStart={pauseForScrub}
      highlight={{ key: "cut-1", view: { start: 0, end: 10 }, band: { start: 2, end: 4 }, bandLabel: "Cut · 2.0 s" }}
      cutAdjust={{ bounds: { minStart: 1, maxStart: 4, minEnd: 2, maxEnd: 6 }, tone: "cut", bandPrefix: "Cut", onCommit: () => {},
        stops: { start: { at: 1, why: "Up to the cut before" }, end: { at: 6, why: "Up to the edit after" } },
        describeEdge: () => ({ text: "Cut “so”", tone: "take-out", delta: "−0.80 s" }), ...cutAdjust }} />,
  ));
  return (which: "start" | "end") => container.querySelector<HTMLButtonElement>(`[data-cut-handle="${which}"]`)!;
}
const stopLine = () => container.querySelector<HTMLElement>(".timeline-cut-stop");
const readoutText = () => container.querySelector(".timeline-cut-readout-text")?.textContent;

it("marks where a dragged edge stops from the moment it moves, and says what stops it once it gets there", async () => {
  const handle = await mountStopped();
  expect(stopLine()).toBeNull();

  // On its way out, the place it can't pass is marked on the timeline, so a limit is seen before the edge reaches it.
  await down(handle("start"), 1, 200);
  await move(1, 150);
  expect(stopLine()?.style.left).toBe("10%");
  expect(stopLine()?.classList.contains("is-reached")).toBe(false);
  expect(readoutText()).toBe("Cut “so”");

  // Pulled past it, the edge stays there, and the readout says what is there, keeping how much the move changes.
  await move(1, 40);
  expect(stopLine()?.classList.contains("is-reached")).toBe(true);
  expect(readoutText()).toBe("Up to the cut before");
  expect(container.querySelector(".timeline-cut-readout-delta")?.textContent).toBe("−0.80 s");

  // Let go, the mark goes with the readout.
  await up(1, 40);
  expect(stopLine()).toBeNull();

  // The other edge has its own stop.
  await down(handle("end"), 2, 400);
  await move(2, 900);
  expect(stopLine()?.style.left).toBe("60%");
  expect(readoutText()).toBe("Up to the edit after");
  await esc();
  expect(stopLine()).toBeNull();
});

it("marks the cut an edge meets, and with Shift held the place it stops short of it", async () => {
  const handle = await mountStopped({ meets: { start: { at: 1, short: 1.5, sliver: 1.5 } } });
  await down(handle("start"), 1, 200);
  await move(1, 40);
  // Landing on the cut beside it, the readout says it joins it, and the mark is where that cut is.
  expect(stopLine()?.style.left).toBe("10%");
  expect(readoutText()).toBe("Cut “so”");
  expect(handle("start").classList.contains("is-meeting")).toBe(true);

  // Shift keeps footage between them: the edge stops short, and so does the mark.
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  expect(stopLine()?.style.left).toBe("15%");
  expect(readoutText()).toBe("Up to the cut before");
  await esc();
});

it("does not open precise zoom when pausing on a cut edge or pausing mid-drag", async () => {
  vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 200) => ({
    mediaId, from, to,
    peaks: Array.from({ length: points }, () => 0.5),
    rms: Array.from({ length: points }, () => 0.25),
  }));
  const onCommit = vi.fn();
  const start = await mountCut(onCommit, { withAudio: true });
  expect(start.title).toContain("drag up for frame steps");

  // Holding still on the handle never opens the close-up.
  await down(start, 1, 200, 70);
  await act(async () => { await new Promise(done => setTimeout(done, HOLD_MS + 120)); });
  expect(container.querySelector(".timeline-range-loupe")).toBeNull();
  expect(container.querySelector(".waveform-zoom-lens")).toBeNull();

  // Dragging to a new spot and pausing keeps normal coarse drag and readout without opening precise zoom.
  await move(1, 250, 70);
  await act(async () => { await new Promise(done => setTimeout(done, HOLD_MS + 120)); });
  expect(container.querySelector(".timeline-range-loupe")).toBeNull();
  expect(container.querySelector(".waveform-zoom-lens")).toBeNull();
  expect(container.querySelector(".timeline-slider")?.classList.contains("is-wave-zoom")).toBe(false);
  expect(container.querySelector(".timeline-cut-readout")?.textContent).toContain("Put back “really”");

  await up(1, 250, 70);
  expect(onCommit).toHaveBeenCalledExactlyOnceWith({ start: 2.5, end: 4 });
});

it("enters compact precise zoom on drag-up without covering the timeline waveform, and exits smoothly on drag-down", async () => {
  vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 200) => ({
    mediaId, from, to,
    peaks: Array.from({ length: points }, (_, i) => i % 6 < 3 ? 0.65 : 0.12),
    rms: Array.from({ length: points }, (_, i) => i % 6 < 3 ? 0.32 : 0.05),
  }));
  const onCommit = vi.fn();
  const start = await mountCut(onCommit, { withAudio: true });

  // Drag coarsely to 2.5 s (250 px).
  await down(start, 1, 200, 70);
  await move(1, 250, 70);
  expect(container.querySelector(".timeline-range-loupe")).toBeNull();
  expect(video.currentTime).toBeCloseTo(2.5, 5);

  // Drag up to enter compact precise zoom.
  const liftedY = 70 - CUT_PRECISE_UP_PX - 6;
  await move(1, 250, liftedY);
  await act(async () => { await Promise.resolve(); });

  const loupe = container.querySelector<HTMLElement>(".timeline-range-loupe");
  expect(loupe).not.toBeNull();
  expect(loupe!.classList.contains("is-compact")).toBe(true);
  expect(loupe!.classList.contains("is-cut-trim")).toBe(true);
  expect(loupe!.textContent).toContain("Put back “really”");
  // Zoomed waveform sits embedded inside the loupe above the timeline — never covering or dimming the timeline's own waveform.
  expect(loupe!.querySelector(".waveform-zoom-inline")).not.toBeNull();
  expect(loupe!.querySelector(".waveform-zoom-band.is-cut")).not.toBeNull();
  expect(loupe!.querySelector(".waveform-zoom-origin")).not.toBeNull();
  expect(container.querySelector(".waveform-zoom-lens")).toBeNull();
  expect(container.querySelector(".timeline-slider")?.classList.contains("is-wave-zoom")).toBe(false);

  // Jog 3 frames right in precise mode: +30 px = +3/30 s = 2.6 s (not 2.8 s).
  await move(1, 250 + 3 * LOUPE_PX_PER_FRAME, liftedY);
  expect(video.currentTime).toBeCloseTo(2.6, 5);

  // Slight vertical drift inside the hysteresis band stays in precise mode.
  await move(1, 250 + 3 * LOUPE_PX_PER_FRAME, 70 - CUT_PRECISE_DOWN_PX - 2);
  expect(container.querySelector(".timeline-range-loupe")).not.toBeNull();

  // Dragging back down exits precise mode with zero jump in edge position.
  const returnedY = 70 - CUT_PRECISE_DOWN_PX + 4;
  await move(1, 280, returnedY);
  expect(container.querySelector(".timeline-range-loupe")).toBeNull();
  expect(container.querySelector(".timeline-cut-readout")).not.toBeNull();
  expect(video.currentTime).toBeCloseTo(2.6, 5);

  // Coarse dragging resumes 1:1 from 2.6 s (+20 px = +0.2 s -> 2.8 s).
  await move(1, 300, returnedY);
  expect(video.currentTime).toBeCloseTo(2.8, 5);

  // Dragging up a second time re-enters precise mode at 2.8 s and steps 1 frame forward.
  await move(1, 300, liftedY);
  expect(container.querySelector(".timeline-range-loupe")).not.toBeNull();
  await move(1, 300 + LOUPE_PX_PER_FRAME, liftedY);
  expect(video.currentTime).toBeCloseTo(2.8 + 1 / FPS, 5);

  await up(1, 300 + LOUPE_PX_PER_FRAME, liftedY);
  expect(container.querySelector(".timeline-range-loupe")).toBeNull();
  expect(onCommit).toHaveBeenCalledTimes(1);
  expect(onCommit.mock.calls[0]![0].start).toBeCloseTo(2.8 + 1 / FPS, 5);
  expect(onCommit.mock.calls[0]![0].end).toBe(4);
});

it("cancels cleanly on Esc while in drag-up precise mode without committing", async () => {
  const onCommit = vi.fn();
  const start = await mountCut(onCommit);
  await down(start, 1, 200, 70);
  await move(1, 250, 70);
  const liftedY = 70 - CUT_PRECISE_UP_PX - 6;
  await move(1, 250, liftedY);
  await move(1, 250 + 2 * LOUPE_PX_PER_FRAME, liftedY);
  expect(container.querySelector(".timeline-range-loupe")).not.toBeNull();

  await esc();
  expect(container.querySelector(".timeline-range-loupe")).toBeNull();
  expect(onCommit).not.toHaveBeenCalled();
});

it("ends an edge drag when another edit opens under it, and saves nothing onto that edit", async () => {
  const commits: string[] = [];
  const render = (name: string, band: { start: number; end: number }) => act(async () => root.render(
    <TimelineScrubber start={0} duration={20} playhead={5} fps={FPS} frameAt={() => undefined} onSeek={t => player.seek(t, true)}
      onScrubStart={pauseForScrub}
      highlight={{ key: name, view: { start: 0, end: 10 }, band, bandLabel: name }}
      cutAdjust={{ bounds: { minStart: 0, maxStart: band.end, minEnd: band.start, maxEnd: 10 }, tone: "edit",
        onCommit: next => commits.push(`${name} ${next.start.toFixed(2)}-${next.end.toFixed(2)}`) }} />,
  ));
  await render("A", { start: 2, end: 3 });
  const end = container.querySelector<HTMLButtonElement>('[data-cut-handle="end"]')!;
  await down(end, 1, 300);
  await move(1, 400);
  // ↓, K or X opens the next edit while the edge is still held.
  await render("B", { start: 6, end: 7 });
  await move(1, 420);
  await up(1, 420);

  expect(commits).toEqual([]);
  expect(container.querySelector(".timeline-cut-readout-text")).toBeNull();
  // The next edit's edges are its own to drag.
  const next = container.querySelector<HTMLButtonElement>('[data-cut-handle="end"]')!;
  await down(next, 2, 700);
  await move(2, 750);
  await up(2, 750);
  expect(commits).toEqual(["B 6.00-7.50"]);
});

it("shows a cut's edges that can't move, dimmed, saying why, and lets a press scrub the timeline instead", async () => {
  const onCommit = vi.fn();
  const why = "Can’t drag this cut: “Theme” runs across it. Revise (R) to change it.";
  const handle = await mountStopped({ bounds: { minStart: 2, maxStart: 2, minEnd: 4, maxEnd: 4 }, locked: why, onCommit });
  for (const edge of ["start", "end"] as const) {
    expect(handle(edge).classList.contains("is-locked")).toBe(true);
    expect(handle(edge).title).toBe(why);
    expect(handle(edge).getAttribute("aria-disabled")).toBe("true");
  }
  await down(handle("start"), 1, 200);
  await move(1, 260);
  await up(1, 260);
  expect(onCommit).not.toHaveBeenCalled();
  expect(container.querySelector(".timeline-cut-readout")).toBeNull();
  // The press went on to the timeline under it, which went to where it was pressed.
  expect(usePlayerStore.getState().time).toBeCloseTo(2, 1);
  await act(async () => {
    handle("start").focus();
    handle("start").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(onCommit).not.toHaveBeenCalled();
});

it("shows a fixed cut edge while leaving the other one draggable", async () => {
  const onCommit = vi.fn();
  const handle = await mountStopped({ bounds: { minStart: 2, maxStart: 2, minEnd: 2, maxEnd: 6 }, onCommit });
  expect(handle("start").getAttribute("aria-disabled")).toBe("true");
  expect(handle("end").hasAttribute("aria-disabled")).toBe(false);
  await down(handle("end"), 1, 400);
  await move(1, 350);
  await up(1, 350);
  expect(onCommit).toHaveBeenCalledWith({ start: 2, end: 3.5 });
});

it("moves a cut by the distance dragged when the pointer grabs the outside of a grip", async () => {
  const onCommit = vi.fn();
  const handle = await mountStopped({ onCommit });
  await down(handle("start"), 1, 194);
  await move(1, 244);
  await up(1, 244);
  expect(onCommit).toHaveBeenCalledWith({ start: 2.5, end: 4 });
});

it("moves a cut by ten frames with the chosen arrow modifier and leaves playback keys unchanged", async () => {
  useShortcutsStore.getState().setBinding("nudgeEdge", "Alt");
  const onCommit = vi.fn();
  const handle = await mountStopped({ onCommit });
  const start = handle("start");
  expect(start.title).toMatch(/Alt|Option/);
  await act(async () => { start.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true })); });
  expect(onCommit.mock.lastCall?.[0].start).toBeCloseTo(2 + 10 / FPS);
  expect(useShortcutsStore.getState().bindings.stepFrameForward).toBe("Shift+ArrowRight");
});

it("toggles snapping with the chosen modifier even while the pointer stays still", async () => {
  useShortcutsStore.getState().setBinding("freeTrim", "Alt");
  const handle = await mountStopped({ meets: { start: { at: 1, short: 1.5, sliver: 1.5 } } });
  const key = (type: string, key: string) => act(async () => {
    window.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, altKey: type === "keydown" && key === "Alt", shiftKey: type === "keydown" && key === "Shift" }));
    await new Promise(requestAnimationFrame);
  });
  await down(handle("start"), 1, 200);
  await move(1, 40);
  await key("keydown", "Shift");
  expect(stopLine()?.style.left).toBe("10%");
  await key("keyup", "Shift");
  await key("keydown", "Alt");
  expect(stopLine()?.style.left).toBe("15%");
  await key("keyup", "Alt");
  expect(stopLine()?.style.left).toBe("10%");
  await esc();
});
