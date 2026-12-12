// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MediaLanes, type PreviewStrip } from "./TimelineFilmstrip";
import { PlayerTimeline } from "./TimelineScrubber";
import { api } from "../../lib/client";

let root: Root;
let container: HTMLDivElement;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps its stills when resized while hidden in full screen and re-measures on a visible resize", () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let width = 480;
  let onResize = () => {};
  vi.stubGlobal("ResizeObserver", class {
    constructor(private cb: () => void) {}
    observe() { onResize = this.cb; }
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(54);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  const preview: PreviewStrip = { id: "rnd_fs", version: "v1", fps: 30 };
  act(() => {
    root.render(<MediaLanes start={0} duration={60} pictureAspect={16 / 9} frameAt={() => undefined} preview={preview}
      visibleStart={0} visibleSpan={60} />);
  });
  act(() => {
    for (const img of container.querySelectorAll("img[src]")) img.dispatchEvent(new Event("load"));
  });

  const strip = () => container.querySelector<HTMLElement>(".timeline-filmstrip")!;
  const stillUrls = () => [...container.querySelectorAll<HTMLImageElement>(".timeline-filmstrip img")].map(img => img.getAttribute("src"));
  const resize = (next: number) => {
    width = next;
    act(() => { onResize(); vi.advanceTimersByTime(150); });
  };

  const initialUrls = stillUrls();
  expect(initialUrls).toHaveLength(5);
  expect(initialUrls.every(Boolean)).toBe(true);
  expect(strip().classList.contains("is-loading")).toBe(false);

  // Entering full screen hides the lane and widens it to the full window.
  container.style.visibility = "hidden";
  resize(1440);
  expect(stillUrls()).toEqual(initialUrls);
  expect(strip().classList.contains("is-loading")).toBe(false);

  // Leaving full screen restores visibility at the original width with no reload.
  container.style.visibility = "";
  resize(480);
  expect(stillUrls()).toEqual(initialUrls);
  expect(strip().classList.contains("is-loading")).toBe(false);

  // A visible width change still re-measures and requests stills for the new width.
  resize(960);
  expect(stillUrls()).toHaveLength(10);
  expect(strip().classList.contains("is-loading")).toBe(true);
});

it.each([true, false])("backs a resized timeline with its own pictures when Transcript opens (sheets: %s)", async sheets => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let width = 960;
  let resize = () => {};
  vi.stubGlobal("ResizeObserver", class {
    constructor(private cb: () => void) {}
    observe(el: HTMLElement) { if (el.classList.contains("timeline-filmstrip")) resize = this.cb; }
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(54);
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(640);
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(360);
  const drawImage = vi.fn();
  const context = { drawImage, clearRect: vi.fn(), setTransform: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<PlayerTimeline duration={60} subjectKey="project"
    previewStrip={sheets ? { id: "render", version: "v1", fps: 30 } : undefined}
    frameAt={time => `https://engine.test/frame/${time.toFixed(2)}`} onSeek={() => {}} />));
  const strip = container.querySelector<HTMLElement>(".timeline-filmstrip")!;
  const load = async () => {
    for (let i = 0; i < 10; i++) await act(async () => {
      for (const img of strip.querySelectorAll("img[src]:not([data-loaded])")) img.dispatchEvent(new Event("load"));
    });
  };
  await load();
  for (const [next, count] of [[640, 7], [960, 10]] as const) {
    const previous = [...strip.querySelectorAll("img[data-loaded]")];
    expect(previous).toHaveLength(next === 640 ? 10 : 7);
    drawImage.mockClear();
    width = next;
    await act(async () => { resize(); vi.advanceTimersByTime(120); });
    expect(strip.querySelectorAll("img")).toHaveLength(count);
    expect(strip.classList).toContain("is-backed");
    expect(strip.querySelector(".filmstrip-wait")).toBeNull();
    expect(drawImage.mock.calls.some(([image]) => previous.includes(image))).toBe(true);
    await load();
    expect(strip.querySelectorAll("img[data-loaded]")).toHaveLength(count);
  }
});

it("reveals the first ready picture and replaces held slots one at a time without waiting for a slow sheet", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(480);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(54);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const show = (duration: number) => act(async () => root.render(<PlayerTimeline duration={duration}
    previewStrip={{ id: "preview-" + duration, version: String(duration), fps: 30 }}
    frameAt={() => undefined} onSeek={() => {}} />));
  const strip = () => container.querySelector<HTMLElement>(".timeline-filmstrip")!;
  const images = () => [...strip().querySelectorAll(":scope > .timeline-sheet-cell img")];
  const load = (index: number) => act(async () => { images()[index]!.dispatchEvent(new Event("load")); });
  await show(60);
  expect(strip().classList).toContain("is-loading");
  await load(0);
  expect(strip().classList).not.toContain("is-loading");
  expect(images().map(img => img.hasAttribute("data-loaded"))).toEqual([true, true, true, true, false]);
  await load(4);
  await show(61);
  await load(4);
  const cells = [...strip().querySelectorAll(".filmstrip-held > div")];
  expect(cells.map(cell => cell.hasAttribute("data-covered"))).toEqual([false, false, false, false, true]);
  expect(strip().querySelector(".filmstrip-held[data-leaving]")).toBeNull();
  await load(0);
  expect(strip().querySelector(".filmstrip-held[data-leaving]")).toBeTruthy();

  // Resizing as the next edit arrives changes the slot count. A stalled sheet
  // must not leave the entire previous grid covering the newly loaded sheet.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(960);
  await show(62);
  expect(images()).toHaveLength(10);
  await load(0);
  expect(strip().querySelector(".filmstrip-held[data-leaving]")).toBeTruthy();
});

it("keeps its pictures up when the video's finished render takes over from single frames, until the render's own are in", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(480);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(54);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  // The first timeline after a project opens: nothing was drawn before it.
  const show = (previewStrip?: PreviewStrip) => act(async () => root.render(<PlayerTimeline start={0} duration={60} subjectKey="prj:main"
    frameAt={time => `https://engine.test/frame/${time.toFixed(2)}`} previewStrip={previewStrip} onSeek={() => {}} onScrubStart={() => () => {}} />));
  const load = async () => {
    for (let i = 0; i < 20; i++) await act(async () => {
      for (const img of container.querySelectorAll(".timeline-filmstrip img[src]")) img.dispatchEvent(new Event("load"));
    });
  };
  const strip = () => container.querySelector<HTMLElement>(".timeline-filmstrip")!;
  const held = () => [...container.querySelectorAll<HTMLImageElement>(".filmstrip-held img")].map(img => img.getAttribute("src"));
  await show();
  await load();
  const frames = [...strip().querySelectorAll("img")].map(img => img.getAttribute("src"));
  expect(frames).toHaveLength(5);
  expect(strip().classList.contains("is-loading")).toBe(false);

  await show({ id: "rnd_done", version: "v1", fps: 30 });
  expect(strip().classList.contains("is-loading")).toBe(true);
  expect(held()).toEqual(frames);
  expect(container.querySelector(".filmstrip-wait")).toBeNull();

  await load();
  expect(strip().classList.contains("is-loading")).toBe(false);
  await act(async () => { await new Promise(done => setTimeout(done, 700)); });
  expect(held()).toEqual([]);
});

it("backs a returned tab with its own filmstrip before any new frame loads, only for the same cut", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(480);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(54);
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(640);
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(360);
  const drawImage = vi.fn();
  const context = { drawImage, clearRect: vi.fn(), setTransform: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const tab = {};
  const source = { id: "tab-wave", kind: "video" as const, name: "Tab", path: "tab.mp4", duration: 60 };
  const read = vi.spyOn(api, "waveform").mockResolvedValue({ mediaId: source.id, from: 0, to: 60, peaks: [.2, .4, .8] });
  const show = (version: string) => act(async () => root.render(<PlayerTimeline duration={60} subjectKey="video"
    tab={tab} tabKey={version} waveform={{ source, media: [source] }} previewStrip={{ id: "preview", version, fps: 30 }}
    frameAt={() => undefined} onSeek={() => {}} />));
  await show("v1");
  await act(async () => {
    for (const img of container.querySelectorAll(".timeline-filmstrip img[src]")) img.dispatchEvent(new Event("load"));
  });
  await act(async () => root.render(null));
  drawImage.mockClear();
  await show("v1");
  expect(container.querySelector(".timeline-filmstrip.is-backed")).toBeTruthy();
  expect(container.querySelector(".filmstrip-wait")).toBeNull();
  expect(drawImage).toHaveBeenCalled();
  expect(read).toHaveBeenCalledOnce();
  expect(container.querySelector(".timeline-waveform.is-loading")).toBeNull();
  expect(container.querySelector(".timeline-waveform path[d]")).toBeTruthy();
  await act(async () => root.render(null));
  await show("v2");
  expect(container.querySelector(".timeline-filmstrip.is-backed")).toBeNull();
});
