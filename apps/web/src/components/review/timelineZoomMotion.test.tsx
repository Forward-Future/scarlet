// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MediaAsset } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { TimelineScrubber } from "./TimelineScrubber";

const WIDTH = 960;
let root: Root, container: HTMLDivElement;
let now = 0;
let frames = new Map<number, FrameRequestCallback>();
/** Where the last drawing put pictures: [left, right] of each, on the strip. */
let painted: [number, number][] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  now = 0;
  frames = new Map();
  painted = [];
  let id = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { frames.set(++id, fn); return id; });
  vi.stubGlobal("cancelAnimationFrame", (token: number) => frames.delete(token));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(WIDTH);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(54);
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(160);
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(90);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({
    setTransform() {},
    clearRect() { painted = []; },
    drawImage(_: unknown, _sx: number, _sy: number, _sw: number, _sh: number, x: number, _y: number, w: number) { painted.push([x, x + w]); },
  })) as never);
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

const advance = (ms: number) => act(async () => {
  now += ms;
  const due = [...frames.values()];
  frames.clear();
  due.forEach(fn => fn(now));
  await vi.advanceTimersByTimeAsync(ms);
});
const strip = () => container.querySelector<HTMLElement>(".timeline-filmstrip")!;
const stills = () => [...strip().querySelectorAll<HTMLImageElement>("img")];
// Stills take turns on a few connections, so a lane's land over several rounds.
const landStills = async () => {
  for (let i = 0; i < 40 && stills().some(img => img.hasAttribute("src") && !img.hasAttribute("data-loaded")); i++) {
    await act(async () => { for (const img of stills()) if (img.hasAttribute("src")) img.dispatchEvent(new Event("load")); });
  }
};
const press = (label: string) => act(async () => {
  container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
});
/** The first stretch of the strip with no picture on it. */
function bare() {
  let at = 0;
  for (const [left, right] of painted.toSorted((a, b) => a[0] - b[0])) {
    if (left > at + .01) return [at, left];
    at = Math.max(at, right);
  }
  return at >= WIDTH - .01 ? undefined : [at, WIDTH];
}
const bars = () => container.querySelector(".timeline-waveform path")?.getAttribute("d");

async function open(id: string, waveform = api.waveform) {
  vi.spyOn(api, "waveform").mockImplementation(waveform);
  const source = { id, kind: "video", duration: 600, fps: 30, hasAudio: true, status: "ready" } as MediaAsset;
  const media = { source, media: [source] };
  const frameAt = (t: number) => `/frame/${t}`;
  await act(async () => root.render(<TimelineScrubber duration={600} playhead={300} waveform={media} frameAt={frameAt} onSeek={() => {}} />));
  await landStills();
  await advance(400);
}
const peaks = (from: number, to: number, points = 200) =>
  ({ mediaId: "m", from, to, peaks: Array.from({ length: points }, (_, i) => .2 + .6 * Math.abs(Math.sin(i / 9))) });

it("keeps pictures across the whole strip through a zoom in and out, and until the new ones land", async () => {
  await open("zoom-pictures", async (_, from, to, points) => peaks(from, to, points));
  expect(stills().every(img => img.hasAttribute("data-loaded"))).toBe(true);
  for (const way of ["Zoom in", "Zoom in", "Zoom in", "Zoom out", "Zoom out", "Zoom out"]) {
    await press(way);
    for (let ms = 0; ms < 560; ms += 16) {
      expect([way, ms, bare()]).toEqual([way, ms, undefined]);
      await advance(16);
    }
    // It has arrived, and none of its own pictures have: the ones it had stay, with no empty slots over them.
    expect(stills().some(img => img.hasAttribute("data-loaded"))).toBe(false);
    expect([bare(), strip().classList.contains("is-backed"), strip().querySelector(".filmstrip-wait")]).toEqual([undefined, true, null]);
    await landStills();
    await advance(400);
  }
});

it("keeps pictures across the whole strip through a pinch, while it rests and as it goes on", async () => {
  await open("pinch-pictures", async (_, from, to, points) => peaks(from, to, points));
  const track = container.querySelector<HTMLElement>(".timeline-track")!;
  vi.spyOn(track, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, WIDTH, 120));
  const pinch = (deltaY: number) => act(async () => {
    const event = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true });
    Object.defineProperties(event, { ctrlKey: { value: true }, clientX: { value: 700 } });
    track.dispatchEvent(event);
  });
  for (const deltaY of [-20, -20, 20, 20, 20]) {
    for (let i = 0; i < 12; i++) {
      await pinch(deltaY);
      expect([deltaY, i, bare(), container.querySelector(".is-loading > .filmstrip-wait")]).toEqual([deltaY, i, undefined, null]);
      await advance(16);
    }
    await advance(200);
    expect([bare(), strip().classList.contains("is-moving")]).toEqual([undefined, false]);
    if (deltaY < 0) await landStills();
  }
});

it("slides its own slots out of sight only while it moves, and shows them again where it stops", async () => {
  await open("zoom-slots", async (_, from, to, points) => peaks(from, to, points));
  expect(strip().classList.contains("is-moving")).toBe(false);
  await press("Zoom in");
  await advance(60);
  expect(strip().classList.contains("is-moving")).toBe(true);
  await advance(600);
  expect(strip().classList.contains("is-moving")).toBe(false);
});

it("draws the sound all the way through a zoom, with no loading ripple while finer peaks are on their way", async () => {
  let slow = false;
  await open("zoom-sound", (_, from, to, points) => slow ? new Promise(() => {}) : Promise.resolve(peaks(from, to, points)));
  slow = true;
  expect(bars()).toBeTruthy();
  for (const way of ["Zoom in", "Zoom in", "Zoom in", "Zoom in", "Zoom out"]) {
    await press(way);
    for (let ms = 0; ms < 560; ms += 16) {
      expect([way, ms, !!bars(), container.querySelector(".waveform-ripple")]).toEqual([way, ms, true, null]);
      await advance(16);
    }
  }
});

it("keeps the sound drawn while scrolling to either end of a stretch of a longer recording", async () => {
  vi.spyOn(api, "waveform").mockImplementation(async (_, from, to, points) => peaks(from, to, points));
  const source = { id: "scroll-sound", kind: "video", duration: 600, fps: 30, hasAudio: true, status: "ready" } as MediaAsset;
  await act(async () => root.render(<TimelineScrubber start={100} duration={400} playhead={333.3} waveform={{ source, media: [source] }}
    frameAt={() => undefined} onSeek={() => {}} />));
  await press("Zoom in");
  await advance(600);
  const track = container.querySelector<HTMLElement>(".timeline-track")!;
  for (const deltaX of [-37, 37]) {
    for (let i = 0; i < 60; i++) {
      await act(async () => { track.dispatchEvent(new WheelEvent("wheel", { deltaX, bubbles: true, cancelable: true })); });
      expect([deltaX, i, !!bars(), container.querySelector(".waveform-ripple")]).toEqual([deltaX, i, true, null]);
      await advance(16);
    }
  }
});
