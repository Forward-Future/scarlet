// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MediaAsset } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { TimelineScrubber } from "./TimelineScrubber";
import { HOLD_MS } from "./TimelineRange";
import { waveformLensLayout, waveformZoomChunk } from "./WaveformZoomLens";

let root: Root;
let container: HTMLDivElement;

const clip = (id: string, hasAudio = true): MediaAsset => ({
  id,
  kind: "video",
  name: `${id}.mp4`,
  path: `${id}.mp4`,
  hash: id,
  duration: 20,
  status: "ready",
  hasAudio,
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    left: 0, top: 0, right: 800, bottom: 96, width: 800, height: 96, x: 0, y: 0, toJSON() {},
  });
  Object.defineProperty(HTMLElement.prototype, "setPointerCapture", { configurable: true, value() {} });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const pointer = (selector: string, type: string, x: number, y = 0) => act(async () => {
  container.querySelector(selector)!.dispatchEvent(
    new PointerEvent(type, { pointerId: 1, button: 0, isPrimary: true, clientX: x, clientY: y, bubbles: true }),
  );
});

it("computes centered, edge-clamped, tightened, and hidden inline lens layouts", () => {
  const mid = waveformLensLayout({ time: 10, at: 50, span: 20, start: 0, end: 20, width: 700, fps: 30 })!;
  expect(mid.lensWidth).toBe(300);
  expect(mid.lensSpan).toBe(1);
  expect(mid.leftPx).toBe(200);
  expect(mid.cursorPx).toBe(150);
  expect(mid.windowStart).toBeCloseTo(9.5, 6);
  expect(mid.windowEnd).toBeCloseTo(10.5, 6);

  // Near the start edge: lens clamps inside the timeline while keeping cursorPx locked to the playhead.
  const left = waveformLensLayout({ time: 0.4, at: 2, span: 20, start: 0, end: 20, width: 700, fps: 30 })!;
  expect(left.leftPx).toBe(0);
  expect(left.cursorPx).toBeCloseTo(14, 6);
  expect(left.windowStart).toBeCloseTo(0.4 - (14 / 300) * 1, 6);

  // Near the end edge: lens clamps flush right while keeping cursorPx under the playhead.
  const right = waveformLensLayout({ time: 19.6, at: 98, span: 20, start: 0, end: 20, width: 700, fps: 30 })!;
  expect(right.leftPx).toBe(400);
  expect(right.cursorPx).toBeCloseTo(286, 6);

  // Already zoomed close: tightens to ±0.25s, then hides once the timeline itself matches max detail.
  const tight = waveformLensLayout({ time: 5, at: 50, span: 2.2, start: 0, end: 20, width: 700, fps: 30 })!;
  expect(tight.lensSpan).toBe(0.5);
  expect(waveformLensLayout({ time: 5, at: 50, span: 1.0, start: 0, end: 20, width: 700, fps: 30 })).toBeNull();
});

it("reuses one buffered chunk window across consecutive frame jogs", () => {
  const a = waveformZoomChunk(7.5, 0, 120);
  const b = waveformZoomChunk(7.533, 0, 120);
  const c = waveformZoomChunk(7.9, 0, 120);
  expect(b).toEqual(a);
  expect(c).toEqual(a);
  expect(a.from).toBeLessThanOrEqual(7.5 - 3);
  expect(a.to).toBeGreaterThanOrEqual(7.9 + 3);
});

it("opens the inline waveform lens during drag-up scrubbing, jogs without extra fetches, and hides on release", async () => {
  const read = vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 200) => ({
    mediaId, from, to,
    peaks: Array.from({ length: points }, (_, i) => i % 6 < 3 ? 0.65 : 0.12),
    rms: Array.from({ length: points }, (_, i) => i % 6 < 3 ? 0.32 : 0.05),
  }));
  const source = clip("zoom_lens_scrub");
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={20} playhead={7.5} fps={30}
      waveform={{ source, media: [source] }} frameAt={() => undefined} onSeek={() => {}} />,
  ));
  expect(container.querySelector(".waveform-zoom-lens")).toBeNull();

  await pointer(".timeline-slider", "pointerdown", 300, 72);
  await pointer(".timeline-slider", "pointermove", 300, 26);
  await act(async () => { await new Promise(requestAnimationFrame); });
  await act(async () => { await Promise.resolve(); });

  const lens = container.querySelector<HTMLElement>(".waveform-zoom-lens");
  expect(lens).not.toBeNull();
  expect(container.querySelector(".timeline-slider")?.classList.contains("is-wave-zoom")).toBe(true);
  // The lens explains itself: no badge over the timeline, and a single loudness bar path when nothing clips.
  expect(container.querySelector(".waveform-zoom-badge")).toBeNull();
  expect(lens!.querySelectorAll("svg path")).toHaveLength(1);
  expect(lens!.querySelector("svg path")?.getAttribute("d")).toBeTruthy();
  expect(lens!.querySelector(".waveform-clip")).toBeNull();
  const beforeJogTime = lens!.dataset.time;
  const fetchesAfterOpen = read.mock.calls.length;

  // Jogging 2 frames forward updates the lens time cleanly without requesting another waveform chunk.
  await pointer(".timeline-slider", "pointermove", 320, 26);
  await act(async () => { await new Promise(requestAnimationFrame); });
  expect(container.querySelector<HTMLElement>(".waveform-zoom-lens")?.dataset.time).not.toBe(beforeJogTime);
  expect(read.mock.calls.length).toBe(fetchesAfterOpen);

  // Releasing dismisses both the picture loupe and the inline audio lens.
  await pointer(".timeline-slider", "pointerup", 320, 26);
  expect(container.querySelector(".waveform-zoom-lens")).toBeNull();
  expect(container.querySelector(".timeline-slider")?.classList.contains("is-wave-zoom")).toBe(false);
});

it("omits the inline waveform lens for silent footage and shows it while holding in the range close-up", async () => {
  vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 200) => ({
    mediaId, from, to,
    peaks: Array.from({ length: points }, () => 0.5),
    rms: Array.from({ length: points }, () => 0.25),
  }));
  const silent = clip("zoom_lens_silent", false);
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={20} playhead={7.5} fps={30}
      waveform={{ source: silent, media: [silent] }} frameAt={() => undefined} onSeek={() => {}} />,
  ));
  await pointer(".timeline-slider", "pointerdown", 300, 72);
  await pointer(".timeline-slider", "pointermove", 300, 26);
  await act(async () => { await new Promise(requestAnimationFrame); });
  expect(container.querySelector(".scrub-loupe")).not.toBeNull();
  expect(container.querySelector(".waveform-zoom-lens")).toBeNull();
  await pointer(".timeline-slider", "pointerup", 300, 26);

  // With audio present, holding still on the ruler opens both the range close-up and the inline audio lens.
  const audible = clip("zoom_lens_range", true);
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={20} playhead={7.5} fps={30}
      waveform={{ source: audible, media: [audible] }} frameAt={() => undefined} onSeek={() => {}} onRange={() => {}} />,
  ));
  await act(async () => {
    container.querySelector(".timeline-range-zone")!.dispatchEvent(
      new PointerEvent("pointerdown", { pointerId: 2, button: 0, isPrimary: true, clientX: 300, clientY: 10, bubbles: true }),
    );
  });
  await act(async () => { await new Promise(done => setTimeout(done, HOLD_MS + 60)); });
  expect(container.querySelector(".timeline-range-loupe")).not.toBeNull();
  expect(container.querySelector(".waveform-zoom-lens")).not.toBeNull();
  await act(async () => {
    document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 2, button: 0, isPrimary: true, clientX: 300, clientY: 10, bubbles: true }));
  });
  expect(container.querySelector(".timeline-range-loupe")).toBeNull();
  expect(container.querySelector(".waveform-zoom-lens")).toBeNull();
});

it("highlights clipping bars inside the inline waveform lens", async () => {
  vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 200) => ({
    mediaId, from, to,
    peaks: Array.from({ length: points }, (_, i) => i % 20 === 0 ? 0.995 : 0.6),
    rms: Array.from({ length: points }, () => 0.16),
  }));
  const source = clip("zoom_lens_clipping");
  await act(async () => root.render(
    <TimelineScrubber start={0} duration={20} playhead={7.5} fps={30}
      waveform={{ source, media: [source] }} frameAt={() => undefined} onSeek={() => {}} />,
  ));
  await pointer(".timeline-slider", "pointerdown", 300, 72);
  await pointer(".timeline-slider", "pointermove", 300, 26);
  await act(async () => { await new Promise(requestAnimationFrame); });
  await act(async () => { await Promise.resolve(); });

  const lens = container.querySelector<HTMLElement>(".waveform-zoom-lens");
  expect(lens?.querySelectorAll("svg path")).toHaveLength(2);
  expect(lens?.querySelector(".waveform-clip")?.getAttribute("d")).toBeTruthy();

  await pointer(".timeline-slider", "pointerup", 300, 26);
});
