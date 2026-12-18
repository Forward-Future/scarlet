// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { pauseForScrub, player } from "../../lib/player";
import { joinClock } from "../../lib/joinClock";
import { ScrubPreview } from "./ScrubPreview";

let root: Root;
let container: HTMLDivElement;
/** Each frame the bubble asked the engine for: where, whether it was called off, and how to answer it. */
let asked: { url: URL; signal: AbortSignal; answer(ok?: boolean): Promise<void> }[];
let made: string[];
let revoked: string[];
let decoded: { finish(): void; fail(): void }[];
let drawn: Array<string | number>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // One paint per pointer move, run by the test.
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  asked = [];
  made = [];
  revoked = [];
  decoded = [];
  drawn = [];
  vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(function (this: HTMLImageElement) {
    Object.defineProperties(this, { naturalWidth: { value: 640 }, naturalHeight: { value: 360 } });
    return new Promise<void>((finish, fail) => decoded.push({ finish, fail }));
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage(frame: HTMLVideoElement | HTMLImageElement) {
      drawn.push(frame instanceof HTMLVideoElement ? frame.currentTime : frame.src);
    },
  } as unknown as CanvasRenderingContext2D);
  vi.stubGlobal("fetch", vi.fn((input: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const signal = init!.signal!;
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    asked.push({ url: new URL(input), signal, answer: (ok = true) => act(async () => resolve(new Response(ok ? "frame" : "", { status: ok ? 200 : 503 }))) });
  })));
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => { made.push(`blob:frame-${made.length + 1}`); return made.at(-1)!; });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(url => { revoked.push(url); });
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

const frameAt = (time: number, exact?: boolean) => `http://engine.test/projects/p/frame?t=${time}${exact ? "&exact=1" : ""}`;
const show = async (duration = 100, start = 0, file?: string, aspect?: number, withNote = true) => {
  const hoverVideo = file ? { url: file, lastFrame: 100 - 1 / 30 } : undefined;
  await act(async () => root.render(<ScrubPreview start={start} duration={duration} pictureAspect={aspect} frameAt={frameAt} hoverVideo={hoverVideo}
    note={withNote ? <em>Edit 2</em> : undefined}><div className="track" /></ScrubPreview>));
  const bar = container.firstElementChild as HTMLElement;
  bar.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 40);
  Object.defineProperty(bubble(), "offsetWidth", { configurable: true, value: 320 });
  return bar;
};
const bubble = () => container.querySelector<HTMLElement>('[aria-hidden="true"]')!;
const picture = () => container.querySelector("canvas")!;
const finishDecode = () => act(async () => decoded.at(-1)!.finish());
const stamp = () => bubble().querySelector("span")!.textContent;
const pointer = (bar: HTMLElement, type: string, clientX: number, init: PointerEventInit = {}) => act(async () => {
  bar.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, ...init }));
  vi.advanceTimersByTime(16);
});

it("shows the time and a frame for where the pointer is, asking for one frame at a time", async () => {
  const bar = await show();
  expect(bubble().hidden).toBe(true);
  await pointer(bar, "pointermove", 250);
  // A quarter of the way along 100 seconds. The bubble carries the note for what the pointer is over.
  expect(bubble().hidden).toBe(false);
  expect(stamp()).toBe("0:25.000");
  // The time is set in the interface's face, as every other time is, not the mono face.
  expect(bubble().querySelector("span")!.className).toContain("var(--font-time)");
  expect(bubble().querySelector("span")!.className).not.toContain("font-mono");
  expect(bubble().querySelector("em")?.textContent).toBe("Edit 2");
  expect(bubble().style.transform).toBe("translateX(90px)");
  // The frame is asked for at twice the bubble's width, ahead of background work, and stays hidden until it has loaded.
  expect(asked).toHaveLength(1);
  expect([asked[0]!.url.searchParams.get("t"), asked[0]!.url.searchParams.get("w"), asked[0]!.url.searchParams.get("priority")]).toEqual(["25", "640", "interactive"]);
  expect(picture().hidden).toBe(true);
  // The pointer moves on twice while that frame is on its way. Neither move queues a request of its own.
  await pointer(bar, "pointermove", 400);
  await pointer(bar, "pointermove", 500);
  expect(stamp()).toBe("0:50.000");
  expect(asked).toHaveLength(1);
  // Show completed samples during a sweep, then ask for the latest position.
  await asked[0]!.answer();
  expect(picture().hidden).toBe(true);
  await finishDecode();
  expect(drawn).toEqual(["blob:frame-1"]);
  expect(asked.map(a => a.url.searchParams.get("t"))).toEqual(["25", "50"]);
  await asked[1]!.answer();
  expect(picture().hidden).toBe(false);
  expect(drawn).toEqual(["blob:frame-1"]);
  await finishDecode();
  expect(picture().hidden).toBe(false);
  expect(drawn).toEqual(["blob:frame-1", "blob:frame-2"]);
  // Back over a place whose frame is showing asks for nothing.
  await pointer(bar, "pointermove", 500);
  expect(asked).toHaveLength(2);
});

it("sizes the hover frame to the picture while giving edit notes their full width", async () => {
  const bar = await show(100, 0, "/portrait.mp4", 9 / 16, false);
  expect(parseFloat(picture().style.aspectRatio)).toBe(9 / 16);
  expect(bubble().style.getPropertyValue("--scrub-picture-width")).toBe("min(180px, 22.5dvh)");
  expect(bar.querySelector("video")!.hidden).toBe(true);
  expect(bubble().style.width).toBe("");
  Object.defineProperty(bubble(), "offsetWidth", { configurable: true, value: 180 });
  await pointer(bar, "pointerenter", 995);
  expect(bubble().style.transform).toBe("translateX(820px)");
  await show(100, 0, "/portrait.mp4", 9 / 16, true);
  expect(bubble().style.width).toBe("320px");
  expect(bubble().style.getPropertyValue("--scrub-picture-width")).toBe("min(180px, 22.5dvh)");
});

it("calls off the frame on its way when the pointer leaves, and frees the last frame when the timeline goes", async () => {
  const bar = await show();
  await pointer(bar, "pointermove", 100);
  await asked[0]!.answer();
  await finishDecode();
  await pointer(bar, "pointermove", 900);
  expect(asked).toHaveLength(2);
  expect(asked[1]!.signal.aborted).toBe(false);
  await pointer(bar, "pointerleave", 900);
  // The engine's decoder is free at once, and the bubble is gone with its frame.
  expect(asked[1]!.signal.aborted).toBe(true);
  expect([bubble().hidden, picture().hidden]).toEqual([true, true]);
  // Over the timeline again, the same place is asked for afresh.
  await pointer(bar, "pointerenter", 900);
  expect(asked.map(a => a.url.searchParams.get("t"))).toEqual(["10", "90", "90"]);
  await asked[2]!.answer();
  // Decoded bytes were released on drawing. A late decode after unmount never paints.
  expect(revoked).toEqual(["blob:frame-1"]);
  await act(async () => root.render(null));
  await finishDecode();
  expect(drawn).toEqual(["blob:frame-1"]);
  expect(revoked).toEqual(["blob:frame-1", "blob:frame-2"]);
});

it("keeps the time and hides the picture when a frame can't be had", async () => {
  const bar = await show();
  await pointer(bar, "pointermove", 300);
  await asked[0]!.answer(false);
  expect(bubble().hidden).toBe(false);
  expect(stamp()).toBe("0:30.000");
  expect(picture().hidden).toBe(true);
  expect(made).toEqual([]);
  // A frame whose bytes can't be drawn stays hidden too.
  await pointer(bar, "pointermove", 600);
  await asked[1]!.answer();
  await act(async () => decoded.at(-1)!.fail());
  expect(picture().hidden).toBe(true);
});

it("follows a drag with exact frames, ignores a button held from elsewhere and touch, and hides when the drag ends", async () => {
  const bar = await show(60, 120);
  // A pointer that arrives with a button already down is a drag from somewhere else, and a finger doesn't hover.
  await pointer(bar, "pointermove", 500, { buttons: 1 });
  await pointer(bar, "pointermove", 500, { pointerType: "touch" });
  expect(bubble().hidden).toBe(true);
  expect(asked).toEqual([]);
  // The timeline starts at 2:00 and runs a minute. A press starts a drag: its frames are the exact ones.
  await pointer(bar, "pointerdown", 500, { buttons: 1 });
  expect(stamp()).toBe("2:30.000");
  expect(asked[0]!.url.searchParams.get("exact")).toBe("1");
  // Another pointer doesn't move it, and only the dragging pointer's release ends it.
  await pointer(bar, "pointermove", 900, { pointerId: 2, buttons: 1 });
  expect(stamp()).toBe("2:30.000");
  await pointer(bar, "pointerup", 500, { pointerId: 2 });
  expect(bubble().hidden).toBe(false);
  // Leaving the track mid-drag keeps the bubble: the drag is still on.
  await pointer(bar, "pointerleave", 500);
  expect(bubble().hidden).toBe(false);
  await pointer(bar, "pointerup", 500);
  expect(bubble().hidden).toBe(true);
  expect(asked[0]!.signal.aborted).toBe(true);
});

it("draws no bubble for a video with no length yet", async () => {
  const bar = await show(0);
  await pointer(bar, "pointermove", 500);
  expect(bubble().hidden).toBe(true);
  expect(asked).toEqual([]);
});

it("ends a drag that is let go off the timeline, so the bubble goes when the pointer leaves", async () => {
  const bar = await show(60, 120);
  // A press in a cut's red band plays its passage and never captures the pointer: the release can land anywhere.
  await pointer(bar, "pointerdown", 500, { buttons: 1 });
  expect(bubble().hidden).toBe(false);
  await act(async () => { window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, isPrimary: true, button: 0 })); });
  expect(bubble().hidden).toBe(true);
  // Back over the track it hovers again, and leaving hides it: the drag isn't still on.
  await pointer(bar, "pointermove", 700);
  expect(bubble().hidden).toBe(false);
  expect(asked.at(-1)!.url.searchParams.get("exact")).toBeNull();
  await pointer(bar, "pointerleave", 700);
  expect(bubble().hidden).toBe(true);
});

it("seeks one muted movie on the timeline clock and paints each completed seek", async () => {
  const bar = await show(40, 60, "/working-cut.mp4");
  const movie = bar.querySelector("video")!;
  let ready = 0, seeking = false, at = 0;
  const seek = vi.fn((t: number) => { at = t; seeking = true; });
  Object.defineProperties(movie, {
    readyState: { get: () => ready }, seeking: { get: () => seeking },
    duration: { value: 100.02 }, videoWidth: { value: 960 }, videoHeight: { value: 540 }, currentTime: { get: () => at, set: seek },
  });
  expect(movie.muted).toBe(true);
  expect(movie.preload).toBe("metadata");
  expect(movie.getAttribute("src")).toBe("/working-cut.mp4");
  await pointer(bar, "pointerenter", 250);
  ready = 1;
  movie.dispatchEvent(new Event("loadedmetadata"));
  expect(seek.mock.calls).toEqual([[70]]);
  await pointer(bar, "pointermove", 500);
  await pointer(bar, "pointermove", 750);
  expect(seek).toHaveBeenCalledTimes(1);
  ready = 4;
  seeking = false;
  movie.dispatchEvent(new Event("seeked"));
  expect(seek.mock.calls).toEqual([[70], [90]]);
  expect(drawn).toEqual([70]);
  expect(picture().hidden).toBe(false);
  seeking = false;
  movie.dispatchEvent(new Event("seeked"));
  expect(picture().hidden).toBe(false);
  expect(movie.paused).toBe(true);
  expect(drawn).toEqual([70, 90]);
  await pointer(bar, "pointerleave", 750);
  expect(picture().hidden).toBe(true);
  await pointer(bar, "pointerenter", 752);
  expect(picture().hidden).toBe(false);
  expect(seek).toHaveBeenCalledTimes(2);
  expect(asked).toHaveLength(0);
  await pointer(bar, "pointermove", 1000);
  expect(seek).toHaveBeenLastCalledWith(99.75);
  await pointer(bar, "pointerdown", 752, { buttons: 1 });
  expect(picture().hidden).toBe(true);
  expect(asked[0]!.url.searchParams.get("exact")).toBe("1");
});

it("keeps the decoder across zooms and releases it when the preview file changes or closes", async () => {
  const bar = await show(100, 0, "/first.mp4");
  const movie = bar.querySelector("video")!;
  const load = vi.spyOn(movie, "load");
  const setFile = vi.spyOn(movie, "src", "set");
  await show(10, 30, "/first.mp4");
  expect(load).not.toHaveBeenCalled();
  expect(setFile).not.toHaveBeenCalled();
  await show(10, 30, "/revised.mp4");
  expect(load).toHaveBeenCalledTimes(1);
  expect(setFile).toHaveBeenCalledWith("/revised.mp4");
  await act(async () => root.render(null));
  expect(movie.hasAttribute("src")).toBe(false);
});

/** The page's player, which opens the same file and wants its picture first. */
function openMonitor() {
  const monitor = document.createElement("div");
  monitor.className = "watch-monitor";
  document.body.append(monitor);
  const add = (inside: HTMLElement = monitor) => {
    const video = document.createElement("video");
    const state = { readyState: 0, seeking: false, videoWidth: 960 };
    for (const key of Object.keys(state) as (keyof typeof state)[]) Object.defineProperty(video, key, { get: () => state[key] });
    inside.append(video);
    return (change: Partial<typeof state>, event: string) => act(async () => { Object.assign(state, change); video.dispatchEvent(new Event(event)); });
  };
  onTestFinished(() => monitor.remove());
  return { monitor, add };
}
const copy = () => container.querySelector("video")!.getAttribute("src");

it("opens its copy of the file once the player has a picture", async () => {
  const { monitor, add } = openMonitor();
  const main = add();
  await show(100, 0, "/working-cut.mp4");
  expect(copy()).toBeNull();
  await main({ readyState: 1, seeking: true }, "loadedmetadata");
  // Opened at the playhead's place: the first frame isn't on screen until that seek is done.
  await main({ readyState: 2 }, "loadeddata");
  expect(copy()).toBeNull();
  // A player out of sight says nothing about the one that shows.
  const parked = document.createElement("div");
  parked.dataset.parked = "";
  monitor.append(parked);
  await add(parked)({ readyState: 4 }, "loadeddata");
  expect(copy()).toBeNull();
  await main({ seeking: false }, "seeked");
  expect(copy()).toBe("/working-cut.mp4");
  // Zooming keeps it. The next file waits for its own picture again, and the old one is let go at once.
  await show(10, 30, "/working-cut.mp4");
  expect(copy()).toBe("/working-cut.mp4");
  await main({ readyState: 0 }, "emptied");
  await show(10, 30, "/revised.mp4");
  expect(copy()).toBeNull();
  await main({ readyState: 3 }, "loadeddata");
  expect(copy()).toBe("/revised.mp4");
});

it("opens its copy at once beside a player that has a picture", async () => {
  await openMonitor().add()({ readyState: 4 }, "loadeddata");
  await show(100, 0, "/working-cut.mp4");
  expect(copy()).toBe("/working-cut.mp4");
});

it("opens its copy at the first hover, not for a drag, and after a few seconds without the player", async () => {
  const main = openMonitor().add();
  const bar = await show(100, 0, "/working-cut.mp4");
  await pointer(bar, "pointerdown", 250, { buttons: 1 });
  await pointer(bar, "pointerup", 250);
  expect(copy()).toBeNull();
  asked = [];
  await pointer(bar, "pointermove", 500);
  expect(copy()).toBe("/working-cut.mp4");
  // It waits for the copy, as a hover always did, rather than have the engine decode the same frame.
  expect(asked).toEqual([]);
  // Once open, the player's own picture doesn't open it again: that would drop the frame under the pointer.
  const setFile = vi.spyOn(container.querySelector("video")!, "src", "set");
  await main({ readyState: 4 }, "loadeddata");
  await act(async () => { vi.advanceTimersByTime(2_500); });
  expect(setFile).not.toHaveBeenCalled();
  await main({ readyState: 0 }, "emptied");
  // One that failed waits its turn to be opened again, whatever the pointer does.
  container.querySelector("video")!.dispatchEvent(new Event("error"));
  await pointer(bar, "pointermove", 600);
  expect(copy()).toBeNull();

  await show(100, 0, "/revised.mp4");
  await act(async () => { vi.advanceTimersByTime(2_400); });
  expect(copy()).toBeNull();
  await act(async () => { vi.advanceTimersByTime(100); });
  expect(copy()).toBe("/revised.mp4");
});

it("stops waiting for the player when the timeline goes", async () => {
  const main = openMonitor().add();
  await show(100, 0, "/working-cut.mp4");
  const movie = container.querySelector("video")!;
  await act(async () => root.render(null));
  expect(vi.getTimerCount()).toBe(0);
  await main({ readyState: 4 }, "loadeddata");
  expect(movie.hasAttribute("src")).toBe(false);
});

it("uses the engine at the current position when the movie fails, and opens the file again a little later", async () => {
  const bar = await show(100, 0, "/unavailable.mp4");
  const movie = bar.querySelector("video")!;
  await pointer(bar, "pointermove", 150);
  await pointer(bar, "pointermove", 350);
  movie.dispatchEvent(new Event("error"));
  expect(movie.hasAttribute("src")).toBe(false);
  expect(asked.map(a => a.url.searchParams.get("t"))).toEqual(["35"]);
  await asked[0]!.answer();
  await finishDecode();
  expect(picture().hidden).toBe(false);
  // The decoder is let go, and opened again after a pause.
  await act(async () => { vi.advanceTimersByTime(2_000); });
  expect(movie.getAttribute("src")).toBe("/unavailable.mp4");
  // Failing again, it waits twice as long.
  movie.dispatchEvent(new Event("error"));
  expect(movie.hasAttribute("src")).toBe(false);
  await act(async () => { vi.advanceTimersByTime(2_000); });
  expect(movie.hasAttribute("src")).toBe(false);
  await act(async () => { vi.advanceTimersByTime(2_000); });
  expect(movie.getAttribute("src")).toBe("/unavailable.mp4");
});

it("gives a slow seek's hover the engine's stills and keeps the decoder for the next hover", async () => {
  const bar = await show(100, 0, "/working-cut.mp4");
  const movie = bar.querySelector("video")!;
  let ready = 0, at = 0, seeking = false;
  const seek = vi.fn((t: number) => { at = t; seeking = true; });
  Object.defineProperties(movie, {
    readyState: { get: () => ready }, seeking: { get: () => seeking },
    duration: { value: 100 }, videoWidth: { value: 960 }, videoHeight: { value: 540 }, currentTime: { get: () => at, set: seek },
  });
  await pointer(bar, "pointermove", 350);
  // The wait for the file's index doesn't count against the seek.
  await act(async () => { vi.advanceTimersByTime(2_000); });
  expect(asked).toEqual([]);
  ready = 1;
  movie.dispatchEvent(new Event("loadedmetadata"));
  expect(seek).toHaveBeenLastCalledWith(35);
  await act(async () => { vi.advanceTimersByTime(499); });
  expect(asked).toEqual([]);
  // The seek is too slow: this hover shows stills from here on, and the decoder stays open.
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(asked.map(a => a.url.searchParams.get("t"))).toEqual(["35"]);
  expect(movie.getAttribute("src")).toBe("/working-cut.mp4");
  await asked[0]!.answer();
  await finishDecode();
  await pointer(bar, "pointermove", 600);
  expect(asked.map(a => a.url.searchParams.get("t"))).toEqual(["35", "60"]);
  expect(seek).toHaveBeenCalledTimes(1);
  // The next hover goes back to the movie.
  await pointer(bar, "pointerleave", 600);
  ready = 4;
  seeking = false;
  movie.dispatchEvent(new Event("seeked"));
  await pointer(bar, "pointerenter", 700);
  expect(seek).toHaveBeenLastCalledWith(70);
  expect(asked).toHaveLength(2);
});

it("waits a few seconds at most for a file's index before giving the hover stills", async () => {
  const bar = await show(100, 0, "/working-cut.mp4");
  const movie = bar.querySelector("video")!;
  await pointer(bar, "pointermove", 350);
  await act(async () => { vi.advanceTimersByTime(2_999); });
  expect(asked).toEqual([]);
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(asked.map(a => a.url.searchParams.get("t"))).toEqual(["35"]);
  expect(movie.getAttribute("src")).toBe("/working-cut.mp4");
});

it("releases a slow obsolete decode once the pointer settles, and cancels a pending retarget on leave", async () => {
  const bar = await show();
  await pointer(bar, "pointermove", 100);
  await pointer(bar, "pointermove", 250);
  await pointer(bar, "pointermove", 900);
  vi.advanceTimersByTime(64);
  expect(asked[0]!.signal.aborted).toBe(true);
  expect(asked.map(a => a.url.searchParams.get("t"))).toEqual(["10", "90"]);
  await pointer(bar, "pointermove", 500);
  await pointer(bar, "pointerleave", 500);
  vi.advanceTimersByTime(500);
  expect(asked[1]!.signal.aborted).toBe(true);
  expect(asked).toHaveLength(2);
});

it("keeps a drag's bubble through the page handing it a new way to ask for frames", async () => {
  const bar = await show(60, 120);
  await pointer(bar, "pointerdown", 500, { buttons: 1 });
  expect([bubble().hidden, stamp()]).toEqual([false, "2:30.000"]);
  // The project or its media changed under the drag, as they do while videos cache or Scarlet works: the page builds
  // `frameAt` again. The drag is still on, and its bubble goes on following the pointer with the new one's frames.
  const newer = (time: number, exact?: boolean) => `http://engine.test/projects/p/frame?v=2&t=${time}${exact ? "&exact=1" : ""}`;
  await act(async () => root.render(<ScrubPreview start={120} duration={60} frameAt={newer} note={<em>Edit 2</em>}><div className="track" /></ScrubPreview>));
  expect(bubble().hidden).toBe(false);
  await asked[0]!.answer();
  await finishDecode();
  await pointer(bar, "pointermove", 750, { buttons: 1 });
  expect([bubble().hidden, stamp()]).toEqual([false, "2:45.000"]);
  expect([asked.at(-1)!.url.searchParams.get("v"), asked.at(-1)!.url.searchParams.get("exact")]).toEqual(["2", "1"]);
  await pointer(bar, "pointerup", 750);
  expect(bubble().hidden).toBe(true);
});

it("keeps a drag's bubble after the frame-by-frame close-up closes and after the view pages", async () => {
  const render = (start: number, suspended: boolean) => act(async () => root.render(
    <ScrubPreview start={start} duration={100} suspended={suspended} frameAt={frameAt}><div className="track" /></ScrubPreview>));
  const bar = await show(100, 0, undefined, undefined, false);
  await pointer(bar, "pointerdown", 500, { buttons: 1 });
  await pointer(bar, "pointermove", 520, { buttons: 1 });
  expect(bubble().hidden).toBe(false);
  // Dragged up into the close-up and back down: the bubble is set up again, and the drag goes on.
  await render(0, true);
  await render(0, false);
  await pointer(bar, "pointermove", 600, { buttons: 1 });
  expect([bubble().hidden, stamp()]).toEqual([false, "1:00.000"]);
  // Dragged past the end of a zoomed view, which turns to the next page.
  await render(40, false);
  await pointer(bar, "pointermove", 300, { buttons: 1 });
  expect([bubble().hidden, stamp()]).toEqual([false, "1:10.000"]);
  await pointer(bar, "pointerup", 300);
  expect(bubble().hidden).toBe(true);
  // Let go while the close-up had the drag: the next hover with a button held isn't a drag.
  await pointer(bar, "pointerdown", 500, { buttons: 1 });
  await render(40, true);
  await act(async () => { window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 })); });
  await render(40, false);
  await pointer(bar, "pointermove", 500, { buttons: 1 });
  expect(bubble().hidden).toBe(true);
});

it("holds the last drawn hover still while the pointer moves into another sample", async () => {
  const bar = await show();
  await pointer(bar, "pointerenter", 100);
  await asked[0]!.answer();
  await finishDecode();
  expect(picture().hidden).toBe(false);
  await pointer(bar, "pointermove", 800);
  expect(stamp()).toBe("1:20.000");
  expect(picture().hidden).toBe(false);
  await asked[1]!.answer();
  expect(drawn).toEqual(["blob:frame-1"]);
  await finishDecode();
  expect(drawn).toEqual(["blob:frame-1", "blob:frame-2"]);
});

it("keeps a visible movie frame through the next hover seek", async () => {
  const bar = await show(100, 0, "/working-cut.mp4");
  const movie = bar.querySelector("video")!;
  let at = 0, seeking = false;
  Object.defineProperties(movie, {
    readyState: { get: () => seeking ? 1 : 4 }, seeking: { get: () => seeking },
    duration: { value: 100 }, videoWidth: { value: 960 }, videoHeight: { value: 540 },
    currentTime: { get: () => at, set: (t: number) => { at = t; seeking = true; } },
  });
  await pointer(bar, "pointerenter", 0);
  expect(picture().hidden).toBe(false);
  await pointer(bar, "pointermove", 800);
  expect(at).toBe(80);
  expect(picture().hidden).toBe(false);
  await pointer(bar, "pointermove", 900);
  expect(picture().hidden).toBe(false);
  seeking = false;
  movie.dispatchEvent(new Event("seeked"));
  expect(at).toBe(90);
});

function attachMonitor() {
  const monitor = document.createElement("video");
  monitor.src = "/working-cut.mp4";
  let next = 0;
  const callbacks = new Map<number, VideoFrameRequestCallback>();
  monitor.requestVideoFrameCallback = cb => { callbacks.set(++next, cb); return next; };
  monitor.cancelVideoFrameCallback = id => { callbacks.delete(id); };
  const present = (mediaTime: number) => {
    const pending = [...callbacks.values()];
    callbacks.clear();
    for (const draw of pending) draw(performance.now(), { mediaTime } as VideoFrameCallbackMetadata);
  };
  Object.defineProperties(monitor, {
    currentSrc: { value: monitor.src },
    readyState: { value: 4 }, duration: { value: 100 }, videoWidth: { value: 960 }, videoHeight: { value: 540 },
  });
  player.attach(monitor);
  const gesture = new AbortController();
  const finish = pauseForScrub(gesture.signal);
  return { monitor, present, release() { gesture.abort(); finish(); player.detach(); } };
}

it("draws exact drag frames from the same paused file without asking the engine to decode them again", async () => {
  const bar = await show(100, 0, "/working-cut.mp4");
  const { monitor, present, release } = attachMonitor();
  try {
    for (let i = 1; i <= 24; i++) {
      await pointer(bar, i === 1 ? "pointerdown" : "pointermove", i * 10, { buttons: 1 });
      player.seek(i, true);
      monitor.dispatchEvent(new Event("seeked"));
      // Drawing the old frame at the new seek time would show the wrong picture.
      if (i === 1) {
        present(0);
        expect(drawn).toEqual([]);
      }
      present(i / 100 * 100);
      // Serve any independent stills too, so this sequence also counts requests on the previous implementation.
      if (asked.length > decoded.length) {
        await asked.at(-1)!.answer();
        await finishDecode();
      }
    }
    await pointer(bar, "pointerup", 240);
    expect(asked).toHaveLength(0);
    expect(drawn).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    expect(monitor.currentTime).toBe(24);
    expect(bubble().hidden).toBe(true);
  } finally { release(); }
});

it("uses the engine for a different clock and falls back if the matching decoder stalls", async () => {
  const bar = await show(100, 0, "/working-cut.mp4");
  const { monitor, present, release } = attachMonitor();
  try {
    player.setJoins(monitor, joinClock([{ start: 5, end: 10 }], 30));
    await pointer(bar, "pointerdown", 300, { buttons: 1 });
    expect(asked[0]!.url.searchParams.get("t")).toBe("30");
    await pointer(bar, "pointerup", 300);
    player.setJoins(monitor, undefined);
    await pointer(bar, "pointerdown", 400, { buttons: 1 });
    await pointer(bar, "pointermove", 500, { buttons: 1 });
    monitor.currentTime = 50;
    monitor.dispatchEvent(new Event("seeked"));
    present(40);
    expect(drawn).toEqual([]);
    expect(asked).toHaveLength(1);
    vi.advanceTimersByTime(150);
    expect(asked[1]!.url.searchParams.get("t")).toBe("50");
    expect(asked[1]!.url.searchParams.get("exact")).toBe("1");
    await pointer(bar, "pointerup", 500);
    expect(asked[1]!.signal.aborted).toBe(true);
  } finally { release(); }
});

it("cannot reuse a frame from a different edit or from a player replaced during the seek", async () => {
  const bar = await show(100, 0, "/working-cut.mp4");
  const { monitor, present, release } = attachMonitor();
  try {
    await pointer(bar, "pointerdown", 500, { buttons: 1 });
    monitor.src = "/another-cut.mp4";
    monitor.currentTime = 50;
    present(50);
    expect(drawn).toEqual([]);
    await pointer(bar, "pointermove", 600, { buttons: 1 });
    expect(asked[0]!.url.searchParams.get("t")).toBe("60");
    await pointer(bar, "pointerup", 600);
    vi.advanceTimersByTime(150);
    expect(asked).toHaveLength(1);
  } finally { release(); }
});

it("discards a late exact drag sample after the pointer moves", async () => {
  const bar = await show();
  await pointer(bar, "pointerdown", 300, { buttons: 1 });
  await asked[0]!.answer();
  await pointer(bar, "pointermove", 600, { buttons: 1 });
  await finishDecode();
  expect(drawn).toEqual([]);
  await asked[1]!.answer();
  await finishDecode();
  expect(drawn).toEqual(["blob:frame-2"]);
});
