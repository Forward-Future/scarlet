// @vitest-environment happy-dom
import { openOptions, selectOption } from "../../test/selectOption";
import { act, StrictMode, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, Outlet } from "react-router-dom";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { fullRenderContext, type Render } from "@scarlet/shared";
import { NO_CAPTION_TRACK, NO_CAPTIONS_IN_RANGE, snapToFrame, timelineDuration } from "@scarlet/timeline";
import { MonitorPlayback } from "../components/player/MonitorPlayback";
import { usePictureWait } from "../components/player/usePictureWait";
import { TimelineScrubber } from "../components/review/TimelineScrubber";
import { TimelineWaveform } from "../components/review/TimelineWaveform";
import { FramingPreview } from "../components/review/FramingPreview";
import { ReviewActions } from "../components/review/ReviewActions";
import { WindowActions } from "../components/shell/WorkspaceNavigation";
import { api } from "../lib/client";
import { buildDb, mc, PRJ } from "../lib/mock/fixtures";
import { joinClock } from "../lib/joinClock";
import { player } from "../lib/player";
import { cutFrameUrl, interactiveFrameUrl, scrubFrameUrl } from "../components/review/thumbs";
import { fetchFrame } from "../components/review/previewFrame";
import { dispatchWsEvent } from "../lib/realtime";
import { useProjectStore, type ProjectData } from "../stores/project";
import { useUiStore } from "../stores/ui";
import { transcriptChunks } from "../components/transcript/useTranscriptWindow";
import { mediaClipsFor } from "../lib/transcriptMap";
import { CutPreview } from "./WatchPage";
import { usePlayerStore } from "../stores/player";
import { resetShortcutsStore, useShortcutsStore } from "../stores/shortcuts";
import * as cutStream from "../lib/cutStream";
import { desktop } from "../lib/desktop";
import { ExportSheet, LOADING_LATEST_EDIT } from "../components/review/ExportVideo";
import { resumeExports, useExports } from "../lib/exportJobs";
import { ExportStarNotice } from "../components/shell/ExportStarNotice";

vi.mock("../components/shell/AppShell", () => ({
  AppShell: () => <Outlet />,
}));
vi.mock("./ProjectsPage", () => ({ ProjectsPage: () => <><Link to="/">Projects</Link><WindowActions /></> }));
vi.mock("../components/agent/Composer", () => ({ Composer: () => null }));

let root: Root;
let container: HTMLDivElement;
let data: ProjectData;
const initialStore = useProjectStore.getState();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  usePlayerStore.setState({ time: 0, duration: 0, playing: false });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const db = buildDb();
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
  vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
  vi.spyOn(api, "cutReviewDraft").mockResolvedValue({});
  const project = db.projects.find((p) => p.id === PRJ)!;
  data = {
    id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
    tasks: db.tasks, taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
    fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
  };
  useProjectStore.setState({
    current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined),
  });
  localStorage.clear();
  useUiStore.setState({ exportNotice: null, exportStarNotice: "unseen" });
  useExports.setState({ jobs: {} });
  vi.spyOn(desktop, "keepVideoExport").mockResolvedValue();
  vi.spyOn(api, "releaseRender").mockResolvedValue();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState(initialStore, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = (element: ReactNode) => act(async () => root.render(element));
const click = (element: HTMLElement) => act(async () => element.click());
const labeled = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
const zoomLevel = () => container.querySelector<HTMLOutputElement>(".timeline-zoom-level")!;
// The label says what is in view ("Fit", "50 s"); how far the timeline is zoomed is kept on it for these checks.
const zoomPct = () => `${zoomLevel().dataset.zoom}%`;
const zoomSlider = () => container.querySelector<HTMLInputElement>(".timeline-zoom-slider")!;
// Dragging the zoom slider to its left end shows the whole video: there is no Fit button.
const fitBySlider = () => act(() => {
  const input = zoomSlider();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "0");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
});
const exportButton = () => container.querySelector<HTMLButtonElement>('button[form="export-working-cut"]');
const buttonByText = (text: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === text);
const button = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text));

function sizeWaveformLane(width: number) {
  vi.stubGlobal("ResizeObserver", class {
    constructor(private measure: () => void) {}
    observe(el: Element) { Object.defineProperty(el, "clientWidth", { value: width }); this.measure(); }
    disconnect() {}
  });
}

it("shows the loading ripple until the audible clips in this window have their measured peaks", async () => {
  sizeWaveformLane(24); // Ten bars in the headless layout.
  const video = { ...data.media[0]!, id: "wave-video" };
  const mic = { ...data.media[1]!, id: "wave-mic" };
  const tracks = data.timeline!.tracks;
  const timeline = { ...data.timeline!, tracks: [
    { ...tracks[0]!, clips: [mc("screen", video.id, 0, 10, 0)] },
    { ...tracks[1]!, clips: [mc("mic", mic.id, 0, 5, 5)] },
  ] };
  const draw = (ingesting: boolean, mediaPaused = false, duration = 10) => show(<TimelineWaveform
    timeline={timeline} media={[video, { ...mic, status: ingesting ? "ingesting" : "ready" }]} mediaPaused={mediaPaused} start={0} duration={duration} />);
  const ripple = () => container.querySelector('[aria-label="Loading audio waveform"]');
  let finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  vi.mocked(api.waveform).mockImplementation(async (mediaId, from, to) => {
    if (mediaId === mic.id) await hold;
    return { mediaId, from, to, peaks: [mediaId === mic.id ? .5 : 0] };
  });

  await draw(true, false, 5);
  expect(ripple()).toBeNull(); // The mic is outside this window.
  await draw(true);
  expect(ripple()).toBeTruthy();
  expect(container.querySelector("path")).toBeNull();
  expect(api.waveform).toHaveBeenLastCalledWith(video.id, 0, 10, 1000, false, false, { audioTrack: 0 });
  await draw(true, true);
  expect(ripple()).toBeNull();
  await draw(false);
  expect(ripple()).toBeTruthy();
  await act(async () => finish());
  expect(ripple()).toBeNull();
  const bars = container.querySelector("path")?.getAttribute("d")?.match(/M[\d.]+/g);
  expect(bars).toEqual(["M5.5", "M6.5", "M7.5", "M8.5", "M9.5"]);
});

it("settles a failed waveform read and ignores a late response from a previous source", async () => {
  sizeWaveformLane(24);
  const video = data.media[0]!;
  let finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  vi.mocked(api.waveform).mockImplementation(async (mediaId, from, to) => {
    if (mediaId === "wave-failed") throw Error("No waveform");
    await hold;
    return { mediaId, from, to, peaks: [1] };
  });
  const draw = (id: string, hasAudio = true) => show(<TimelineWaveform source={{ ...video, id, hasAudio }}
    media={[]} start={0} duration={10} />);
  await draw("wave-slow");
  expect(container.querySelector(".waveform-ripple")).toBeTruthy();
  await draw("wave-silent", false);
  expect(container.querySelector(".waveform-ripple")).toBeNull();
  expect(api.waveform).toHaveBeenCalledTimes(1);
  await draw("wave-failed");
  expect(container.querySelector(".waveform-ripple")).toBeNull();
  await act(async () => finish());
  expect(container.querySelector(".waveform-ripple")).toBeNull();
  expect(container.querySelector("path[d]")?.getAttribute("d")).toBeFalsy();
});

it("keeps decoded stills through cache lookup and slow frame requests until a replacement can be shown", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(84);
  const scrubber = (version: string, duration: number, pending = false) =>
    <TimelineScrubber duration={duration} playhead={0} previewStrip={pending ? null : undefined}
      frameAt={t => `/${version}/frame/${t}`} onSeek={() => {}} />;
  const strip = () => container.querySelector<HTMLElement>(".timeline-filmstrip")!;
  const own = () => [...strip().querySelectorAll<HTMLImageElement>(":scope > div:not(.filmstrip-held) > img")];
  const overlay = () => strip().querySelector(".filmstrip-held");
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  vi.useFakeTimers();
  try {
    await show(scrubber("v1", 8));
    const original = own();
    expect(original).toHaveLength(2);
    await act(() => { for (const img of original) img.dispatchEvent(new Event("load")); });

    await show(scrubber("v2", 9, true));
    await tick(1000);
    expect(own()).toEqual([]);
    expect(overlay()?.querySelector("img")).toBe(original[0]);
    expect(overlay()?.hasAttribute("data-leaving")).toBe(false);

    await show(scrubber("v2", 9));
    expect(strip().querySelector(".filmstrip-wait")).toBeNull();
    await tick(4000);
    expect(overlay()?.hasAttribute("data-leaving")).toBe(false);
    // A new still covers the held one in its own slot; the rest stay held until every new still has settled.
    await act(() => { own()[0]!.dispatchEvent(new Event("load")); });
    const heldCells = [...overlay()!.children];
    expect(heldCells.map(cell => cell.hasAttribute("data-covered"))).toEqual([true, false]);
    expect(overlay()?.hasAttribute("data-leaving")).toBe(false);
    await act(() => { own()[1]!.dispatchEvent(new Event("load")); });
    expect(overlay()?.hasAttribute("data-leaving")).toBe(true);
    await tick(650);
    expect(overlay()).toBeNull();
    expect(own()[0]!.hasAttribute("data-loaded")).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("hands on the stills it shows when it is built again before its own have all landed, as a pass's saves do", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(84);
  const scrubber = (version: string, duration: number) =>
    <TimelineScrubber duration={duration} playhead={0} frameAt={t => `/${version}/frame/${t}`} onSeek={() => {}} />;
  const strip = () => container.querySelector<HTMLElement>(".timeline-filmstrip")!;
  const own = () => [...strip().querySelectorAll<HTMLImageElement>(":scope > div:not(.filmstrip-held) > img")];
  const held = () => [...strip().querySelectorAll(".filmstrip-held > div")];
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  vi.useFakeTimers();
  try {
    await show(scrubber("v1", 8));
    const first = own();
    await act(() => { for (const img of first) img.dispatchEvent(new Event("load")); });
    // The next cut's first still lands; its second is still on its way when the cut after it arrives.
    await show(scrubber("v2", 9));
    await tick(4000);
    const second = own();
    await act(() => { second[0]!.dispatchEvent(new Event("load")); });
    await show(scrubber("v3", 10));
    expect(own().every(img => !img.hasAttribute("data-loaded"))).toBe(true);
    // Its own first still, and the first cut's second where its own hadn't reached.
    expect(held().map(cell => cell.querySelector("img"))).toEqual([second[0], first[1]]);
    // Nothing of its own yet: the timeline still shows pictures.
    expect(strip().querySelector(".filmstrip-held")?.hasAttribute("data-leaving")).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("retains the crop of each held preview-sheet cell and releases the old picture when every new frame fails", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(90);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(84);
  const scrubber = (duration: number, cached = false) =>
    <TimelineScrubber duration={duration} playhead={0} pictureAspect={9 / 16} onSeek={() => {}}
      previewStrip={cached ? { id: "portrait", version: "v1", fps: 30 } : undefined} frameAt={t => `/frame/${t}`} />;
  await show(scrubber(8, true));
  const cells = [...container.querySelectorAll(".timeline-sheet-cell")];
  expect(cells).toHaveLength(2);
  await act(() => { cells[0]!.querySelector("img")!.dispatchEvent(new Event("load")); });
  await show(scrubber(9));
  expect(container.querySelector(".filmstrip-held .timeline-sheet-cell:last-child")).toBe(cells[1]);
  expect((cells[1]!.querySelector("img")!).style.left).toBe("-100%");
  await act(() => {
    for (const img of container.querySelectorAll(".timeline-filmstrip > div:not(.filmstrip-held) > img")) {
      img.dispatchEvent(new Event("error"));
    }
  });
  expect(container.querySelector(".filmstrip-held[data-leaving]")).toBeTruthy();
  await show(scrubber(10));
  expect(container.querySelector(".filmstrip-held")).toBeNull();
});

it("loads the picture and the sound as one wave, and lands them together when they finish within a beat", async () => {
  // A busy runner can pause between the stills finishing and the lane hold starting.
  // Keep that handoff in the same instant and start partway through a wave.
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  vi.advanceTimersByTime(1000);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(84);
  const releases: (() => void)[] = [];
  vi.mocked(api.waveform).mockImplementation((mediaId, from, to) =>
    new Promise(resolve => releases.push(() => resolve({ mediaId, from, to, peaks: [.5, .8] }))));
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const scrubber = (id: string) => <TimelineScrubber duration={8} playhead={0} frameAt={t => `/${id}/frame/${t}`} onSeek={() => {}}
    waveform={{ source: { ...data.media[0]!, id, hasAudio: true }, media: [] }} />;
  const strip = () => container.querySelector<HTMLElement>(".timeline-filmstrip")!;
  const ripple = () => container.querySelector<HTMLElement>(".waveform-ripple");
  const loadStills = () => act(async () => {
    for (const img of strip().querySelectorAll("img")) img.dispatchEvent(new Event("load"));
  });

  await show(scrubber("together"));
  // Both lanes wait under the same wave, each started at the wave's current point.
  expect(strip().classList).toContain("is-loading");
  expect(strip().querySelector(".filmstrip-wait > i")).not.toBeNull();
  expect(strip().style.getPropertyValue("--wave-phase")).toMatch(/^-\d+\.\d{3}s$/);
  expect(ripple()?.style.getPropertyValue("--wave-phase")).toMatch(/^-\d+\.\d{3}s$/);
  // The stills are in, but the sound is moments away: they wait for it.
  await tick(160);
  await loadStills();
  expect(strip().querySelectorAll("img[data-loaded]")).toHaveLength(2);
  expect(strip().classList).toContain("is-loading");
  await act(async () => releases.shift()!());
  expect(strip().classList).not.toContain("is-loading");
  expect(ripple()).toBeNull();
  expect(container.querySelector(".timeline-waveform path")?.getAttribute("d")).toBeTruthy();
  // Both waited in view, the stills through their hold too, so both settle in rather than pop.
  expect(strip().classList).toContain("is-arriving");
  expect(container.querySelector(".timeline-waveform svg")?.classList).toContain("is-arriving");

  // When the sound takes longer, the picture shows on its own and the ripple carries on.
  await show(scrubber("picture-first"));
  await loadStills();
  expect(strip().classList).toContain("is-loading");
  await tick(300);
  expect(strip().classList).not.toContain("is-loading");
  expect(ripple()).not.toBeNull();
  await act(async () => releases.shift()!());
  expect(ripple()).toBeNull();

  // The sound first: the stills keep waiting, and show as soon as they are in.
  await show(scrubber("sound-first"));
  await act(async () => releases.shift()!());
  await tick(300);
  expect(ripple()).toBeNull();
  expect(strip().classList).toContain("is-loading");
  await loadStills();
  expect(strip().classList).not.toContain("is-loading");
});

it("skips 1 second with an arrow and 1 frame with Shift, once per key repeat", async () => {
  const onSeek = vi.fn();
  await show(<TimelineScrubber duration={60} playhead={20} fps={24} frameAt={() => undefined} onSeek={onSeek} />);
  const slider = labeled("Position in the video");
  const down = (key: string, shiftKey: boolean, repeat = false) => act(() => {
    slider.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, repeat, bubbles: true }));
  });
  for (const [key, shift, target] of [["ArrowRight", false, 21], ["ArrowLeft", false, 19], ["ArrowRight", true, 481 / 24], ["ArrowLeft", true, 479 / 24]] as const) {
    await down(key, shift);
    expect(onSeek).toHaveBeenLastCalledWith(target);
  }
  // Held, each repeat from the keyboard is one more skip, and nothing keeps seeking after the key is up.
  vi.useFakeTimers();
  try {
    onSeek.mockClear();
    await down("ArrowRight", true);
    await down("ArrowRight", true, true);
    expect(onSeek).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(500);
    expect(onSeek).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it("steps 1 frame on the focused timeline using custom shortcuts without Shift", async () => {
  const onSeek = vi.fn();
  try {
    useShortcutsStore.getState().setBinding("stepFrameBack", ",");
    useShortcutsStore.getState().setBinding("stepFrameForward", ".");
    await show(<TimelineScrubber duration={60} playhead={20} fps={24} frameAt={() => undefined} onSeek={onSeek} />);
    const slider = labeled("Position in the video");
    const down = (key: string, init: KeyboardEventInit = {}) => act(() => {
      slider.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
    });
    await down(".", { code: "Period" });
    expect(onSeek).toHaveBeenLastCalledWith(481 / 24);
    await down(",", { code: "Comma" });
    expect(onSeek).toHaveBeenLastCalledWith(479 / 24);
    await down("ArrowRight");
    expect(onSeek).toHaveBeenLastCalledWith(21);

    // Swapping 1-frame and 1-second onto the arrows makes plain ← / → step 1 frame without Shift.
    useShortcutsStore.getState().resetAll();
    useShortcutsStore.getState().swapBindings("stepFrameBack", "stepBack", "ArrowLeft");
    useShortcutsStore.getState().swapBindings("stepFrameForward", "stepForward", "ArrowRight");
    await down("ArrowRight");
    expect(onSeek).toHaveBeenLastCalledWith(481 / 24);
    await down("ArrowLeft");
    expect(onSeek).toHaveBeenLastCalledWith(479 / 24);
    await down("ArrowRight", { shiftKey: true });
    expect(onSeek).toHaveBeenLastCalledWith(21);
  } finally {
    localStorage.clear();
    resetShortcutsStore();
  }
});

it("seeks on one full-video timeline with keyboard steps and endpoints", async () => {
  const onSeek = vi.fn();
  await show(<TimelineScrubber duration={244} frameAt={() => undefined} onSeek={onSeek} playhead={192} />);
  expect(container.querySelectorAll('[role="slider"]')).toHaveLength(1);
  const slider = labeled("Position in the video");
  for (const [key, target] of [["Home", 0], ["ArrowRight", 193], ["End", 244]] as const) {
    await act(() => slider.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
    expect(onSeek).toHaveBeenLastCalledWith(target);
  }
});

it("writes the ruler's times as the player does, counting the hours past one", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(720);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(68);
  const onSeek = vi.fn();
  // The ruler writes a time as the player does, with no zero before the minutes.
  const stamps = () => [...container.querySelectorAll(".timeline-ruler .ruler-major > span")].map(s => s.textContent);
  await show(<TimelineScrubber duration={2227} playhead={443} frameAt={() => undefined} onSeek={onSeek} />);
  expect(stamps()).toEqual(["0:00", "5:00", "10:00", "15:00", "20:00", "25:00", "30:00"]);
  // Past an hour it counts the hours, as the player does.
  await show(<TimelineScrubber duration={5400} playhead={443} frameAt={() => undefined} onSeek={onSeek} />);
  expect(stamps()).toEqual(["0:00", "15:00", "30:00", "45:00", "1:00:00", "1:15:00"]);
});

it("keeps zoom controls in the row under the timeline and draws no edit points, zoomed or not", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(132);
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  vi.spyOn(window, "matchMedia").mockReturnValue(Object.create(reduced, { matches: { value: true } }));
  const source = data.media[0]!.id;
  const timeline = { ...data.timeline!, tracks: [{ ...data.timeline!.tracks[0]!, kind: "video" as const, hidden: false,
    clips: [mc("a", source, 0, 1, 50), mc("b", source, 0, 2, 51)] }] };
  const seek = vi.fn(), scrub = vi.fn(), selectRange = vi.fn();
  const render = () => show(<TimelineScrubber duration={200} playhead={150}
    waveform={{ timeline, media: [] }} frameAt={() => undefined} onSeek={seek} onScrubStart={scrub} onRange={selectRange} />);
  const rail = () => container.querySelector(".timeline-cuts, .timeline-cut, .timeline-cut-group");
  await render();
  expect(rail()).toBeNull();
  const controls = container.querySelector(".timeline-foot > [aria-label='Timeline zoom']");
  const zoomIn = labeled("Zoom in");
  expect(controls?.contains(zoomIn)).toBe(true);
  expect(labeled("Timeline controls")).toBeNull();
  expect(labeled("Zoom out").disabled).toBe(true);
  expect(zoomPct()).toBe("100%");
  // The label says what is in view, not a percentage: "Fit" for the whole video, with the same words on hover.
  expect([zoomLevel().textContent, zoomLevel().title, zoomLevel().getAttribute("aria-label")]).toEqual(["Fit", "Showing the whole video", "Showing the whole video"]);
  expect(zoomSlider().value).toBe("0");
  expect(button("Show edit points")).toBeUndefined();
  const ruler = container.querySelector(".timeline-ruler")!;
  expect(ruler.textContent).toContain("2:00");
  expect(ruler.textContent).toContain("3:00");
  expect(ruler.querySelector('.ruler-major[style*="75%"]')).toBeTruthy();
  await act(() => zoomIn.dispatchEvent(new PointerEvent("pointerdown", { button: 0, isPrimary: true, bubbles: true })));
  await click(zoomIn);
  expect(rail()).toBeNull();
  await act(() => zoomIn.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true, cancelable: true })));
  expect(zoomPct()).toBe("400%");
  // A quarter of this 3:20 video is in view.
  expect([zoomLevel().textContent, zoomLevel().title]).toEqual(["50 s", "Showing 50 s of 3:20 · 0 fits"]);
  expect(zoomSlider().getAttribute("aria-valuetext")).toBe("Showing 50 s of 3:20 · 0 fits");
  await act(() => zoomIn.dispatchEvent(new KeyboardEvent("keydown", { key: "-", bubbles: true, cancelable: true })));
  expect(zoomPct()).toBe("200%");
  expect(zoomLevel().textContent).toBe("1:40");
  expect(Number(zoomSlider().value)).toBeGreaterThan(0);
  await fitBySlider();
  expect(zoomPct()).toBe("100%");
  expect(zoomLevel().textContent).toBe("Fit");
  expect(seek).not.toHaveBeenCalled();
  expect(scrub).not.toHaveBeenCalled();
  expect(selectRange).not.toHaveBeenCalled();
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(() => zoomIn.dispatchEvent(escape));
  expect(escape.defaultPrevented).toBe(false);
  await act(() => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  expect(labeled("Zoom in")).toBe(zoomIn);
  expect(container.textContent).not.toContain("edit points");
});

it("brings the playhead part of the way to the middle with each zoom in, and leaves it where it is zooming out", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  vi.spyOn(window, "matchMedia").mockReturnValue(Object.create(reduced, { matches: { value: true } }));
  await show(<TimelineScrubber activeShortcuts duration={200} playhead={190} frameAt={() => undefined} onSeek={() => {}} />);
  const key = (name: string) => act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
  const at = () => parseFloat(container.querySelector<HTMLElement>(".timeline-playhead")!.style.transform.slice("translate3d(".length));
  expect(at()).toBeCloseTo(95, 0);
  const seen = [];
  for (let i = 0; i < 4; i++) {
    await key("+");
    seen.push(at());
  }
  // Each zoom moves it closer, never past the middle and never all the way at once.
  for (const [i, left] of seen.entries()) {
    expect(left).toBeGreaterThan(50);
    expect(left).toBeLessThan(i ? seen[i - 1]! : 95);
  }
  expect(seen[0]).toBeGreaterThan(70);
  const near = seen.at(-1)!;
  await key("-");
  expect(at()).toBeCloseTo(near, 5);
});

it("keeps the stretch the editor zoomed to when a new working cut builds the timeline again", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  vi.spyOn(window, "matchMedia").mockReturnValue(Object.create(reduced, { matches: { value: true } }));
  type Extra = Partial<Parameters<typeof TimelineScrubber>[0]>;
  // The working cut as the page hands it over: its version, or none in the moment the head has moved and the new cut is still on its way.
  const render = (version: string | undefined, duration: number, extra: Extra = {}) => show(<TimelineScrubber activeShortcuts duration={duration} playhead={150}
    waveform={{ timeline: version ? { ...data.timeline!, version } : null, media: [] }} frameAt={() => undefined} onSeek={() => {}} {...extra} />);
  const stamps = () => [...container.querySelectorAll(".timeline-ruler .ruler-major > span")].map(s => s.textContent);
  const key = (name: string) => act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
  await render("ver_a", 200);
  const whole = stamps();
  await key("+");
  await key("+");
  // 4×: fifty seconds around the playhead, which each zoom brought nearer the middle.
  const zoomed = stamps();
  expect(zoomed).not.toEqual(whole);
  expect([zoomed[0], zoomed.at(-1)]).toEqual([expect.stringMatching(/2:10$/), expect.stringMatching(/2:40$/)]);
  // A revision lands. The head moves first and the new cut arrives a moment later, ten seconds shorter. The timeline is
  // built again each time, on the stretch it showed.
  await render(undefined, 200);
  expect(stamps()).toEqual(zoomed);
  await render("ver_b", 190);
  expect(stamps()).toEqual(zoomed);
  // A stretch that runs past the new end moves back inside it, at the same scale.
  await render("ver_c", 150);
  expect([stamps()[0], stamps().at(-1)]).toEqual([expect.stringMatching(/1:40$/), expect.stringMatching(/2:20$/)]);
  // Zoomed out to the whole video (0), it stays the whole video whatever the new length.
  await key("0");
  await render("ver_d", 180);
  expect([stamps()[0], stamps().at(-1)]).toEqual([expect.stringMatching(/0:00$/), expect.stringMatching(/2:30$/)]);
  // A stretch the editor moved to with the playhead elsewhere stays in view too, until the playhead moves.
  await key("+");
  await key("+");
  const track = container.querySelector<HTMLElement>(".timeline-track")!;
  await act(() => { track.dispatchEvent(new WheelEvent("wheel", { deltaX: -800, bubbles: true, cancelable: true })); });
  const away = stamps();
  const playhead = () => container.querySelector(".timeline-playhead");
  expect(playhead()).toBeNull();
  await render("ver_e", 180);
  expect([stamps(), playhead()]).toEqual([away, null]);
  await render("ver_e", 180, { playhead: 151 });
  expect(playhead()).not.toBeNull();
  // Other footage starts on the whole of it, as before.
  await render("ver_e", 180, { waveform: { source: data.media[0]!, timeline: { ...data.timeline!, version: "ver_e" }, media: [] } });
  expect([stamps()[0], stamps().at(-1)]).toEqual([expect.stringMatching(/0:00$/), expect.stringMatching(/2:30$/)]);
});

it("zooms to an open change once: a new working cut under it leaves the timeline where the editor put it", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  vi.spyOn(window, "matchMedia").mockReturnValue(Object.create(reduced, { matches: { value: true } }));
  const open = (start: number) => ({ view: { start: start - 5, end: start + 8 }, band: { start, end: start + 3 }, bandLabel: "Zoom", tone: "kept" as const });
  const render = (version: string, highlight?: ReturnType<typeof open>) => show(<TimelineScrubber activeShortcuts duration={200} playhead={150} marks={[]} highlight={highlight}
    waveform={{ timeline: { ...data.timeline!, version }, media: [] }} frameAt={() => undefined} onSeek={() => {}} />);
  const stamps = () => [...container.querySelectorAll(".timeline-ruler .ruler-major > span")].map(s => s.textContent);
  const key = (name: string) => act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
  // Opening the change zooms to it.
  await render("ver_a");
  await render("ver_a", open(100));
  const fitted = stamps();
  expect(fitted[0]).toMatch(/1:36$/);
  // The editor zooms out to look around. A new working cut lands under the open change: the timeline stays zoomed out.
  await key("0");
  const around = stamps();
  expect(around).not.toEqual(fitted);
  await render("ver_b", open(100));
  expect(stamps()).toEqual(around);
  // Another change opening along with the new cut is zoomed to, as any change is when it opens.
  await render("ver_c", open(40));
  expect(stamps()[0]).toMatch(/0:36$/);
});

it("holds the fitted review window until the playhead changes to the open cut's clock", async () => {
  const highlight = { view: { start: 96, end: 114 }, band: { start: 104.75, end: 105.25 } };
  const render = (time: number) => show(<StrictMode><TimelineScrubber playhead={time} duration={300} highlight={highlight}
    frameAt={() => undefined} onSeek={vi.fn()} /></StrictMode>);
  const band = () => container.querySelector<HTMLElement>(".simple-timeline-band");
  await render(0);
  const fitted = band()?.style.left;
  expect(parseFloat(fitted!)).toBeCloseTo(48.61, 2);
  for (const t of [103, 105.25, 111.5, 113]) {
    await render(t);
    expect(band()?.style.left).toBe(fitted);
    expect(container.querySelector(".timeline-playhead")).not.toBeNull();
  }
});

it("draws crowded edits as one cluster that zooms to its run on a press, and a tick that opens its edit, with no note on hover", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  vi.spyOn(window, "matchMedia").mockReturnValue(Object.create(reduced, { matches: { value: true } }));
  const seek = vi.fn(), opened: number[] = [];
  const edit = (time: number, n: number) => ({ time, title: `Edit at ${time}s`, summary: `Summary ${n}`, open: () => { opened.push(n); } });
  // 100 s across 1000 px. Edits 1 to 4 sit 0.4 s apart (4 px), so their ticks would touch. Edit 5 has room.
  await show(<TimelineScrubber duration={100} playhead={0} frameAt={() => undefined} onSeek={seek}
    marks={[edit(10, 1), edit(10.4, 2), edit(10.8, 3), edit(11.2, 4), edit(60, 5)]} />);
  const markers = () => [...container.querySelectorAll<HTMLElement>(".simple-timeline-mark")];
  // Neither says a number or a time: one is a cluster, the other a single tick.
  expect(markers().map(m => [m.textContent, m.classList.contains("is-cluster")])).toEqual([["", true], ["", false]]);
  expect(markers().every(m => m.classList.contains("is-tick") && m.dataset.state === undefined)).toBe(true);
  const strip = () => container.querySelector<HTMLElement>(".simple-timeline-hover")!;
  vi.spyOn(strip(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 24));
  const point = (type: string, clientX: number) => act(() => strip().dispatchEvent(new PointerEvent(type, { pointerId: 1, isPrimary: true, button: 0, clientX, bubbles: true })));
  // Over the cluster the pointer says a press does something, and nothing is written under the frame.
  await point("pointermove", 106);
  expect(strip().classList.contains("is-aimed")).toBe(true);
  expect(container.querySelector(".simple-timeline-need, .simple-timeline-tip")).toBeNull();
  // A press zooms to its run, where each edit has its own tick, and opens nothing.
  await point("pointerdown", 106);
  expect(opened).toEqual([]);
  expect(seek).not.toHaveBeenCalled();
  expect(markers().map(m => m.classList.contains("is-cluster"))).toEqual([false, false, false, false]);
  // Back on the whole video, a press on a tick opens its edit; beside a marker a press scrubs as before.
  await fitBySlider();
  vi.spyOn(strip(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 24));
  await point("pointermove", 620);
  expect(strip().classList.contains("is-aimed")).toBe(false);
  await point("pointerdown", 620);
  await point("pointerup", 620);
  expect(opened).toEqual([]);
  await point("pointerdown", 600);
  expect(opened).toEqual([5]);
});

it("zooms a cluster when another group's tick is under the pointer too", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  vi.spyOn(window, "matchMedia").mockReturnValue(Object.create(reduced, { matches: { value: true } }));
  const openOther = vi.fn(), openCall = vi.fn(), seek = vi.fn();
  await show(<TimelineScrubber duration={100} playhead={0} frameAt={() => undefined} onSeek={seek} marks={[
    { time: 11.1, title: "Edit at 0:11", open: openOther },
    { time: 10.8, title: "Cut at 0:10", group: "call", open: openCall },
    { time: 11.2, title: "Cut at 0:11", group: "call", open: openCall },
  ]} />);
  const cluster = container.querySelector<HTMLElement>(".simple-timeline-mark.is-cluster")!;
  expect([cluster.textContent, cluster.style.left]).toEqual(["", "11%"]);
  const strip = container.querySelector<HTMLElement>(".simple-timeline-hover")!;
  vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 24));
  await act(() => strip.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, isPrimary: true, button: 0, clientX: 111, bubbles: true })));
  expect(openOther).not.toHaveBeenCalled();
  expect(openCall).not.toHaveBeenCalled();
  expect(seek).not.toHaveBeenCalled();
  expect([...container.querySelectorAll(".simple-timeline-mark")].map(mark => mark.classList.contains("is-cluster"))).toEqual([false, false, false]);
});

it("shows the title of what waits on the editor in an amber line under the frame", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
  const dot = (time: number, need?: string) => ({ time, title: `Cut at ${time}`, open: () => {},
    ...need && { state: "check" as const, need } });
  // 100 s across 1000 px: cuts 1 to 3 share a cluster, and the second of them waits on the editor.
  await show(<TimelineScrubber duration={100} playhead={0} frameAt={() => undefined} onSeek={() => {}}
    marks={[dot(10.6), dot(11, "Breath before the price."), dot(11.4), dot(60)]} />);
  const cluster = container.querySelector<HTMLElement>(".simple-timeline-mark")!;
  expect([cluster.textContent, cluster.dataset.state]).toEqual(["", "check"]);
  const strip = container.querySelector<HTMLElement>(".simple-timeline-hover")!;
  vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 24));
  const point = (clientX: number) => act(() => strip.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, isPrimary: true, button: 0, clientX, bubbles: true })));
  await point(108);
  expect(container.querySelector(".simple-timeline-need")?.textContent).toBe("Breath before the price.");
  // A marker with nothing waiting writes nothing under the frame.
  await point(600);
  expect(container.querySelector(".simple-timeline-need")).toBeNull();
});

it("anchors wheel and pinch zoom to the pointer and defers new media samples until the gesture settles", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(50);
  const seek = vi.fn();
  const frameAt = vi.fn((t: number) => "/frame/" + t);
  await show(<TimelineScrubber start={10} duration={100} playhead={35} frameAt={frameAt} onSeek={seek} activeShortcuts />);
  const track = container.querySelector<HTMLElement>(".timeline-track")!;
  vi.spyOn(track, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 400, 120));
  const slider = labeled("Position in the video");
  const playheadX = () => slider.querySelector<HTMLElement>(".timeline-playhead")?.style.transform.slice("translate3d(".length);
  vi.useFakeTimers();
  try {
    // x=200 is one quarter of this nonzero-based timeline, directly over its playhead.
    const wheel = (dy: number, ctrlKey = false) => act(() => {
      const event = new WheelEvent("wheel", { deltaY: dy, bubbles: true, cancelable: true });
      // happy-dom's WheelEvent omits inherited MouseEvent fields.
      Object.defineProperties(event, { ctrlKey: { value: ctrlKey }, clientX: { value: 200 } });
      track.dispatchEvent(event);
    });
    frameAt.mockClear();
    await wheel(-50);
    expect(zoomPct()).toBe("135%");
    await wheel(-50, true);
    expect(zoomPct()).toBe("246%");
    expect(parseFloat(playheadX()!)).toBeCloseTo(25);
    expect(frameAt).not.toHaveBeenCalled();
    await act(() => { vi.advanceTimersByTime(150); });
    expect(frameAt).toHaveBeenCalled();
    await fitBySlider();
    await act(() => vi.advanceTimersByTime(550));
    for (const [type, scale] of [["gesturestart", 1], ["gesturechange", 2], ["gesturechange", 3], ["gestureend", 3]] as const) {
      const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale, clientX: 200 });
      await act(() => track.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
    }
    expect(zoomPct()).toBe("300%");
    expect(parseFloat(playheadX()!)).toBeCloseTo(25);
    const key = (value: string) => act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: value, cancelable: true })));
    await key("+");
    await act(() => vi.advanceTimersByTime(550));
    expect(zoomPct()).toBe("600%");
    await key("-");
    await act(() => vi.advanceTimersByTime(550));
    expect(zoomPct()).toBe("300%");
    await key("0");
    await act(() => vi.advanceTimersByTime(550));
    expect(zoomPct()).toBe("100%");
    expect(seek).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("samples the visible range once and seeks between its stills during a captured drag", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(84);
  const frameAt = vi.fn((t: number) => "/frame/" + t);
  const onSeek = vi.fn();
  const onSelectTime = vi.fn();
  const resume = vi.fn();
  const onScrubStart = vi.fn(() => resume);
  const scrubber = (playhead: number) => <TimelineScrubber start={10} duration={8} playhead={playhead}
    frameAt={frameAt} onSeek={onSeek} onSelectTime={onSelectTime} onScrubStart={onScrubStart} />;
  await show(scrubber(10));
  const images = [...container.querySelectorAll(".timeline-filmstrip img")];
  expect(images.map(el => el.getAttribute("src"))).toEqual(["/frame/12", "/frame/16"]);
  const slider = labeled("Position in the video");
  vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 300, 48));
  Object.defineProperty(slider, "setPointerCapture", { value: vi.fn() });
  const point = (type: string, x: number) => slider.dispatchEvent(new PointerEvent(type, {
    bubbles: true, pointerType: "touch", pointerId: 3, isPrimary: true, clientX: x,
  }));
  point("pointerdown", 175);
  expect(onScrubStart).toHaveBeenCalledOnce();
  expect(onSeek).toHaveBeenLastCalledWith(12);
  for (let x = 200; x <= 250; x++) point("pointermove", x);
  expect(onSeek).toHaveBeenCalledOnce();
  await new Promise(requestAnimationFrame);
  expect(onSeek).toHaveBeenLastCalledWith(14);
  await show(scrubber(14));
  expect(slider.getAttribute("aria-valuenow")).toBe("14");
  expect(container.querySelector<HTMLElement>(".timeline-playhead")?.style.transform).toBe("translate3d(50%, 0, 0)");
  expect(frameAt).toHaveBeenCalledTimes(2);
  expect(onSelectTime).not.toHaveBeenCalled();
  point("pointermove", 300);
  point("pointerup", 410);
  await new Promise(requestAnimationFrame);
  expect(onSelectTime).toHaveBeenCalledExactlyOnceWith(18);
  point("lostpointercapture", 410);
  expect(onSeek).toHaveBeenLastCalledWith(18);
  expect(resume).toHaveBeenCalledOnce();
  point("pointermove", 200);
  expect(onSeek).toHaveBeenCalledTimes(3);
});

it("batches nearby thumbnails from the matching preview and falls back to the new cut after an edit", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(84);
  const preview = { id: "ready-preview", version: "cut-1", fps: 30 };
  const strip = (duration: number, version: string, ready?: typeof preview | null, aspect = 16 / 9) =>
    <TimelineScrubber duration={duration} playhead={0} pictureAspect={aspect} previewStrip={ready} frameAt={t => `/${version}/frame/${t}`} onSeek={() => {}} />;
  const images = () => [...container.querySelectorAll<HTMLImageElement>(".timeline-filmstrip img")];
  await show(strip(8, "cut-1", preview));
  expect(images()).toHaveLength(2);
  expect(images()[1]!.src).toBe(images()[0]!.src);
  const sheet = new URL(images()[0]!.src);
  expect(sheet.pathname).toBe("/api/renders/ready-preview/filmstrip");
  expect(sheet.searchParams.get("version")).toBe("cut-1");
  expect(sheet.searchParams.get("frames")).toBe("60,180");
  expect(sheet.searchParams.get("layout")).toBe("source-aspect");
  // The window keeps a sheet for good: one drawn before iPhone HDR footage matched its stills has another address.
  expect(sheet.searchParams.get("rev")).toBe("2");
  await show(strip(8, "cut-1", preview, 9 / 16));
  expect(images()).toHaveLength(6);
  expect(new Set(images().map(img => new URL(img.src).searchParams.get("frames")))).toEqual(new Set(["20,60,100,140,180,220"]));
  expect(images().at(-1)?.style.left).toBe("-500%");
  expect(parseFloat(images()[0]!.parentElement!.style.aspectRatio)).toBe(9 / 16);
  await show(strip(120, "cut-1", preview));
  expect(new Set(images().map(img => new URL(img.src).searchParams.get("frames")))).toEqual(new Set(["900,2700"]));
  await show(strip(8, "cut-2", null));
  expect(images()).toHaveLength(0);
  await show(strip(8, "cut-2"));
  expect(images().map(img => img.getAttribute("src"))).toEqual(["/cut-2/frame/2", "/cut-2/frame/6"]);
});

it("fills a wide portrait filmstrip across multiple sheets and keeps the same slots for individual stills", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1404);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(64);
  const preview = { id: "portrait", version: "v1", fps: 30 };
  const frameAt = vi.fn((t: number) => `/still/${t}`);
  await show(<TimelineScrubber duration={8} playhead={0} pictureAspect={9 / 16} previewStrip={preview} frameAt={frameAt} onSeek={() => {}} />);
  const images = () => [...container.querySelectorAll<HTMLImageElement>(".timeline-filmstrip img")];
  const slots = images();
  // At 36 px per portrait, 39 frames fill the strip.
  expect(slots).toHaveLength(39);
  const sheets = [...new Set(slots.map(img => img.src))];
  expect(sheets.map(src => new URL(src).searchParams.get("frames")!.split(",").length)).toEqual([20, 19]);
  expect(slots[20]!.style.left).toBe("0%");
  await act(() => slots[0]!.dispatchEvent(new Event("error")));
  expect(images()).toHaveLength(39);
  // Individual stills share two connections and acquire one as each preceding still finishes.
  const requests = images().flatMap(img => img.getAttribute("src") || []);
  expect(requests).toHaveLength(2);
  expect(requests.every(src => src.startsWith("/still/"))).toBe(true);
});

it("resolves cut thumbnails inside the visible source clip, including trims and speed changes", () => {
  const source = data.media[0]!;
  const clip = mc("trim", source.id, 4.12, 10, 2, { speed: 2 });
  const track = { ...data.timeline!.tracks[0]!, clips: [clip] };
  const hidden = { ...track, hidden: true, clips: [mc("hidden", source.id, 0, 10, 0)] };
  const timeline = { ...data.timeline!, tracks: [track, hidden] };
  const at = (t: number) => scrubFrameUrl(undefined, timeline, [source], t);
  expect(at(0)).toBeUndefined();
  expect(at(2)).toBe(api.frameUrl(source.id, 4.12, 160));
  expect(at(3)).toBe(api.frameUrl(source.id, 6, 160));
  expect(scrubFrameUrl(undefined, timeline, [source], 3, true)).toBe(api.frameUrl(source.id, 183 / 30, 160));
  expect(scrubFrameUrl({ ...source, kind: "audio" }, timeline, [source], 3)).toBeUndefined();
});

it("prefers the opaque footage beneath a transparent graphic overlay in scrubFrameUrl", () => {
  const video = { ...data.media[0]!, hasAlpha: false };
  const graphic = { ...data.media[0]!, id: "med_overlay", kind: "image" as const, hasAlpha: true };
  const opaqueCard = { ...data.media[0]!, id: "med_full", kind: "image" as const, hasAlpha: false };
  const baseTrack = { ...data.timeline!.tracks[0]!, id: "v1", clips: [mc("base", video.id, 0, 10, 0)] };
  const overlayTrack = {
    ...data.timeline!.tracks[0]!, id: "v2",
    clips: [mc("gfx", graphic.id, 0, 5, 0), mc("card", opaqueCard.id, 0, 4, 5), mc("solo", graphic.id, 0, 3, 12)],
  };
  const timeline = { ...data.timeline!, tracks: [baseTrack, overlayTrack] };
  const media = [video, graphic, opaqueCard];
  // Transparent graphic over video -> falls through to the opaque video behind it.
  expect(scrubFrameUrl(undefined, timeline, media, 2)).toBe(api.frameUrl(video.id, 2, 160));
  // Opaque upper graphic -> still chosen on top.
  expect(scrubFrameUrl(undefined, timeline, media, 6)).toBe(api.frameUrl(opaqueCard.id, 0, 160));
  // Transparent graphic with nothing beneath -> still shown rather than empty.
  expect(scrubFrameUrl(undefined, timeline, media, 13)).toBe(api.frameUrl(graphic.id, 0, 160));
});

it("turns the play button only when a seek is slow, and gives its icon back when the frame is ready", async () => {
  function Monitor() {
    const ref = useRef<HTMLDivElement>(null);
    return <div ref={ref}><video /><MonitorPlayback playing={false} playable loading={usePictureWait(ref)} onToggle={() => {}} /></div>;
  }
  await show(<Monitor />);
  const video = container.querySelector("video")!;
  const spinner = () => container.querySelector(".monitor-playback > button .animate-spin");
  vi.useFakeTimers();
  try {
    const seek = () => video.dispatchEvent(new Event("seeking"));
    const done = () => video.dispatchEvent(new Event("seeked"));
    await act(() => { seek(); vi.advanceTimersByTime(100); done(); vi.advanceTimersByTime(200); });
    expect([spinner(), container.querySelector('[role="status"]')]).toEqual([null, null]);
    await act(() => { seek(); vi.advanceTimersByTime(200); });
    expect(spinner()).not.toBeNull();
    expect(container.querySelector('.monitor-playback > [role="status"]')?.textContent).toContain("Loading this moment");
    await act(() => { done(); });
    expect([spinner(), container.querySelector('[role="status"]')]).toEqual([null, null]);
  } finally { vi.useRealTimers(); }
});

it("shows a reframe's clock in whole seconds in the simple view, as the player's is", async () => {
  usePlayerStore.setState({ time: 5.25 });
  const original = { timeline: undefined, error: undefined, retry: () => {}, duration: 16, map: undefined, range: undefined, unavailable: undefined };
  const framing = (coarse?: boolean) => <FramingPreview project={data.project} timeline={data.timeline!} original={original} duration={16} before={false} coarse={coarse} onAfter={() => {}} />;
  await show(framing(true));
  expect(container.querySelector(".monitor-clock")?.textContent).toBe("0:05 / 0:16");
  await show(framing());
  expect(container.querySelector(".monitor-clock")?.textContent).toBe("0:05.250 / 0:16.000");
});

/** The timelines open their own copy of the file after this (ScrubPreview). */
async function showMonitorPicture() {
  const video = container.querySelector<HTMLVideoElement>(".watch-monitor video")!;
  Object.defineProperties(video, { readyState: { configurable: true, value: 4 }, videoWidth: { configurable: true, value: 1920 } });
  await act(async () => { video.dispatchEvent(new Event("loadeddata")); });
}

it("samples the displayed timeline when the monitor is playing a version with a cut removed", async () => {
  const noop = () => {};
  const timeline = data.timeline!;
  const clock = joinClock([{ start: 1, end: 3 }], timelineDuration(timeline));
  await show(<MemoryRouter><CutPreview simple={{ marks: [] }} workingCache={{ cache: { state: "ready", url: "/before.mp4" }, startCache: noop }}
    joined={{ version: "after", timeline, clock, file: "/after.mp4" }} active hasCut spot={0} autoPlaySource={false}
    onRetryDraft={noop} onMedia={noop} /></MemoryRouter>);
  expect(container.querySelector(".watch-monitor video")?.getAttribute("src")).toBe("/after.mp4");
  expect(container.querySelector(".timeline-track video")?.getAttribute("src")).toBeNull();
  await showMonitorPicture();
  expect(container.querySelector(".timeline-track video")?.getAttribute("src")).toBe("/before.mp4");
});

it("reuses both timeline previews across a brief panel visit without keeping old or hidden files open", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const draw = (active: boolean, url = "/edit.mp4") => show(<MemoryRouter><CutPreview simple={{ marks: [] }}
    workingCache={{ cache: { state: "ready", url }, startCache: () => {} }} active={active}
    hasCut spot={0} autoPlaySource={false} onRetryDraft={() => {}} onMedia={() => {}} /></MemoryRouter>);
  const previews = () => [...container.querySelectorAll<HTMLVideoElement>(".scrub-preview video")];
  await draw(false);
  expect(previews()).toHaveLength(0);
  await draw(true);
  const original = previews();
  expect(original).toHaveLength(2);
  await draw(false);
  await act(() => { vi.advanceTimersByTime(300); });
  await draw(true);
  await act(() => { vi.advanceTimersByTime(5000); });
  original.forEach((el, index) => {
    expect(previews()[index]).toBe(el);
    expect(el.getAttribute("src")).toBe("/edit.mp4");
  });
  await draw(false);
  await draw(false, "/new.mp4");
  expect(previews()).toHaveLength(0);
  expect(original.every(el => !el.hasAttribute("src"))).toBe(true);
  await draw(true);
  await draw(false);
  await act(() => { vi.advanceTimersByTime(5000); });
  expect(previews()).toHaveLength(0);
  await draw(true);
  await act(() => { hidden.mockReturnValue(true); document.dispatchEvent(new Event("visibilitychange")); });
  expect(previews()).toHaveLength(0);
});

it("releases standby media behind a drawer, a hidden window or paused processing and keeps the selected decoder", async () => {
  const timeline = data.timeline!;
  const clock = joinClock([{ start: 3, end: 4 }], timelineDuration(timeline));
  const joined = { version: "after", timeline, clock, file: "/after.mp4" };
  const draw = (active: boolean) => show(<MemoryRouter><CutPreview simple={{ marks: [], cutPlayback: { key: "cut", start: 1, side: "after" } }}
    workingCache={{ cache: { state: "ready", url: "/before.mp4" }, startCache: () => {} }} joined={joined} active={active}
    hasCut spot={0} autoPlaySource={false} onRetryDraft={() => {}} onMedia={() => {}} /></MemoryRouter>);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const standby = () => container.querySelector(".watch-monitor [data-parked] video");
  await draw(true);
  const current = player.element();
  expect(current?.getAttribute("src")).toBe("/after.mp4");
  expect(standby()).not.toBeNull();
  await draw(false);
  expect(standby()).toBeNull();
  await draw(true);
  expect(player.element()).toBe(current);
  expect(standby()).not.toBeNull();
  await act(() => { hidden.mockReturnValue(true); document.dispatchEvent(new Event("visibilitychange")); });
  expect(standby()).toBeNull();
  expect(player.element()).toBe(current);
  await act(() => {
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    useProjectStore.setState({ current: { ...data, project: { ...data.project, mediaPaused: true } } });
  });
  expect(standby()).toBeNull();
  expect(player.element()).toBe(current);
});

it("keeps both prepared decoders when opening a historical cut before its live render lookup returns", async () => {
  const timeline = { ...data.timeline!, version: "historical" };
  const cut = { start: 3, end: 4 };
  const clock = joinClock([cut], timelineDuration(timeline));
  const before = { version: timeline.version, timeline, start: 1, file: "/historical.mp4" };
  const after = { version: "after", timeline: { ...timeline, version: "after" }, start: 1, end: 6, file: "/after.mp4", clock };
  const pending = { key: "cut", cut, before, after };
  vi.mocked(api.renders).mockImplementation(() => new Promise(() => {}));
  const draw = (side?: "before" | "after") => show(<MemoryRouter><CutPreview
    simple={{ marks: [], cutPlayback: side ? { key: "cut", start: 1, side } : undefined, nextCutPlayback: side ? undefined : pending }}
    workingCache={{ cache: { state: "ready", url: "/working.mp4" }, startCache: () => {} }}
    hasCut active draftVersion={side ? before.version : undefined} draft={side ? timeline : undefined} joined={side === "after" ? after : undefined}
    spot={0} autoPlaySource={false} onRetryDraft={() => {}} onMedia={() => {}} /></MemoryRouter>);
  await draw();
  const original = container.querySelector('video[src="/historical.mp4"]');
  const edited = container.querySelector('video[src="/after.mp4"]');
  expect(original).not.toBeNull();
  expect(edited).not.toBeNull();
  // Parked layers hide with opacity instead of an opaque black cover, so mounting or swapping them never flashes a black box behind the monitor.
  const parkedLayer = original?.closest<HTMLElement>("[data-parked]")?.parentElement?.closest<HTMLElement>("[data-parked]");
  expect(parkedLayer?.style.opacity).toBe("0");
  expect(container.querySelector(".watch-monitor .bg-black")).toBeNull();
  await draw("after");
  expect(player.element()).toBe(edited);
  expect(original?.closest<HTMLElement>("[data-parked]")?.style.opacity).toBe("0");
  expect(edited?.closest<HTMLElement>("[data-parked]")).toBeNull();
  await draw("before");
  expect(player.element()).toBe(original);
});

it("keeps the current audition running when a full file completes and uses it on the next listen", async () => {
  const timeline = data.timeline!;
  const clock = joinClock([{ start: 3, end: 4 }], timelineDuration(timeline));
  const draw = (side: "before" | "after", afterFile?: string) => show(<MemoryRouter><CutPreview
    simple={{ marks: [], cutPlayback: { key: "cut", start: 1, side, afterFile, afterWindow: { url: "/window.mp4", start: 0, end: 7 } } }}
    workingCache={{ cache: { state: "ready", url: "/before.mp4" }, startCache: () => {} }}
    joined={side === "after" ? { version: "after", timeline, clock } : undefined}
    active hasCut spot={0} autoPlaySource={false} onRetryDraft={() => {}} onMedia={() => {}} /></MemoryRouter>);
  await draw("after");
  const current = player.element();
  expect(current?.getAttribute("src")).toBe("/window.mp4");
  await draw("after", "/new-full.mp4");
  expect(player.element()).toBe(current);
  await draw("before", "/new-full.mp4");
  const standby = container.querySelector('video[src="/new-full.mp4"]');
  expect(standby?.closest("[data-parked]")).not.toBeNull();
  await draw("after", "/new-full.mp4");
  expect(player.element()).toBe(standby);
});

it("prepares only After for the next decision and promotes that decoder when the editor steps down", async () => {
  const timeline = data.timeline!;
  const clock = joinClock([{ start: 3, end: 4 }], timelineDuration(timeline));
  const cut = (key: string) => ({ key, cut: { start: 3, end: 4 },
    before: { timeline, version: timeline.version, start: 1, file: "/before.mp4" },
    after: { timeline, version: key, start: 1, end: 6, file: `/${key}.mp4`, clock } });
  const first = cut("first"), next = cut("next");
  const draw = (plan: typeof first, queued?: typeof next) => show(<MemoryRouter><CutPreview simple={{ marks: [],
    cutPlayback: { key: plan.key, start: 1, side: "after" }, nextCutPlayback: queued }}
    workingCache={{ cache: { state: "ready", url: "/before.mp4" }, startCache: () => {} }}
    joined={plan.after} active hasCut spot={0} autoPlaySource={false} onRetryDraft={() => {}} onMedia={() => {}} /></MemoryRouter>);
  const queued = () => container.querySelector('.watch-monitor video[src="/next.mp4"]');
  await draw(first, next);
  expect(container.querySelectorAll(".watch-monitor video")).toHaveLength(3);
  expect(queued()?.closest("[data-parked]")).not.toBeNull();
  await act(() => usePlayerStore.setState({ playing: true, playbackReady: false }));
  expect(queued()).toBeNull();
  await act(() => usePlayerStore.setState({ playbackReady: true }));
  const prepared = queued();
  expect(prepared).not.toBeNull();
  await draw(next);
  expect(player.element()).toBe(prepared);
  expect(prepared?.closest("[data-parked]")).toBeNull();
});

it("steps to the next cut on the decoder that already has the whole video open, and parks no second one on it", async () => {
  const timeline = data.timeline!;
  const cut = (key: string, at: number) => ({ key, cut: { start: at, end: at + 1 },
    before: { timeline, version: timeline.version, start: at - 2, file: "/before.mp4" },
    after: { timeline, version: "head", start: at - 2, end: at + 3, file: "/whole.mp4", clock: joinClock([{ start: at, end: at + 1 }], timelineDuration(timeline)) } });
  const first = cut("first", 3), next = cut("next", 6), last = cut("last", 9);
  const draw = (plan: typeof first, queued?: typeof next) => show(<MemoryRouter><CutPreview simple={{ marks: [],
    cutPlayback: { key: plan.key, start: plan.before.start, side: "after", afterFile: "/whole.mp4" }, nextCutPlayback: queued }}
    workingCache={{ cache: { state: "ready", url: "/before.mp4" }, startCache: () => {} }}
    joined={plan.after} active hasCut spot={0} autoPlaySource={false} onRetryDraft={() => {}} onMedia={() => {}} /></MemoryRouter>);
  const whole = () => [...container.querySelectorAll('.watch-monitor video[src="/whole.mp4"]')];
  await draw(first, next);
  const playing = player.element();
  expect(whole()).toEqual([playing]);
  await draw(next, last);
  expect(player.element()).toBe(playing);
  expect(player.mediaTime(8)).toBe(7); // The next cut's own joins: a second of footage came out at 6.
  expect(whole()).toEqual([playing]);
  await draw(last);
  expect(player.element()).toBe(playing);
});

it("plays a short cut file on its version clock and hands an out-of-window seek back to the full edit", async () => {
  const timeline = data.timeline!;
  const duration = timelineDuration(timeline);
  const clock = joinClock([{ start: 4, end: 5 }], duration);
  const session = { seek: vi.fn(), finishSeek: vi.fn(), dispose: vi.fn(), sourceTime: () => 0, bufferThrough: vi.fn(async () => {}) };
  const open = vi.spyOn(cutStream, "openCutStream").mockReturnValue(session);
  const file = { url: "/cut-window.mp4", start: 1, end: 6 };
  await show(<MemoryRouter><CutPreview simple={{ marks: [], cutPlayback: { key: "cut", start: 2, side: "after", afterWindow: file } }}
    workingCache={{ cache: { state: "ready", url: "/before.mp4" }, startCache: () => {} }} joined={{ version: timeline.version, timeline, clock }}
    active hasCut spot={0} autoPlaySource={false} onRetryDraft={() => {}} onMedia={() => {}} /></MemoryRouter>);
  const video = player.element()!;
  expect(video.getAttribute("src")).toBe(file.url);
  expect(video.getAttribute("crossorigin")).toBeNull();
  expect(container.querySelector<HTMLVideoElement>('video[src="/before.mp4"]')!.getAttribute("crossorigin")).toBeNull();
  Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
  await act(() => player.seek(5.5));
  expect(video.currentTime).toBe(3.5);
  expect(player.elementTime(5.5)).toBe(3.5);
  await act(() => { video.dispatchEvent(new Event("timeupdate")); });
  expect(usePlayerStore.getState().time).toBe(5.5);
  expect(usePlayerStore.getState().duration).toBe(duration);
  expect(open).not.toHaveBeenCalled();
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  let release!: () => void;
  // A faster playback rate or a late animation frame can reach the physical file end before
  // the pulsing transport checks the audition's planned stop. It must still stop exactly there.
  await act(() => { release = player.audition({ start: 2, end: 6.98, skips: [{ start: 4, end: 5, removed: true }] }, 30); });
  await act(() => { video.dispatchEvent(new Event("ended")); });
  expect(usePlayerStore.getState().time).toBeCloseTo(6.98);
  expect(open).not.toHaveBeenCalled();
  expect(player.element()).toBe(video);
  await act(() => release());
  await act(() => usePlayerStore.setState({ playing: false }));
  await act(() => player.seek(8));
  expect(player.element()).not.toBe(video);
  expect(open).toHaveBeenCalledOnce();
  expect(session.seek).toHaveBeenLastCalledWith(7);
  expect(usePlayerStore.getState().time).toBe(8);
  expect(play.mock.contexts.filter(el => el !== video)).toHaveLength(0);
});

/** A Before and After whose whole files are linked to, as a review prepares them. `answer`: what the engine says of a file that won't load. */
async function pairOfFiles(answer: () => Promise<Response>) {
  const timeline = data.timeline!;
  const clock = joinClock([{ start: 4, end: 5 }], timelineDuration(timeline));
  const session = { seek: vi.fn(), finishSeek: vi.fn(), dispose: vi.fn(), sourceTime: () => 0, bufferThrough: vi.fn(async () => {}) };
  const open = vi.spyOn(cutStream, "openCutStream").mockReturnValue(session);
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "HEAD") return new Response("still");
    asked.push(String(input));
    return answer();
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  const before = { ...timeline, version: "original" }, after = { ...timeline, version: "applied" };
  const draw = (side: "before" | "after") => show(<MemoryRouter><CutPreview
    simple={{ marks: [], cutPlayback: { key: "cut", start: 2, side, beforeFile: "/before.mp4", afterFile: "/after.mp4" } }}
    workingCache={{ cache: { state: "ready", url: "/working.mp4" }, startCache: () => {} }} draftVersion={side === "before" ? "original" : undefined} draft={side === "before" ? before : undefined}
    joined={side === "after" ? { version: "applied", timeline: after, clock } : undefined}
    active hasCut spot={0} autoPlaySource={false} onRetryDraft={() => {}} onMedia={() => {}} /></MemoryRouter>);
  const fails = async (el: HTMLVideoElement, times = 3) => { for (let i = 0; i < times; i++) await act(async () => { el.dispatchEvent(new Event("error")); }); };
  return { draw, fails, open, session, asked, play };
}

it.each([["before", 6, 6], ["after", 6, 5]] as const)("plays the sections of a version whose whole file was cleared since it was linked to, from where it was (%s)", async (side, at, media) => {
  const { draw, fails, open, session, asked, play } = await pairOfFiles(async () => new Response(null, { status: 404 }));
  await draw(side);
  const file = player.element()!;
  expect(file.getAttribute("src")).toBe(`/${side}.mp4`);
  await act(async () => { player.seek(at); player.play(); });
  await fails(file);
  expect(buttonByText("Retry")).toBeUndefined();
  expect(player.element()).not.toBe(file);
  expect(asked).toEqual([`/${side}.mp4`]);
  expect(open).toHaveBeenCalledOnce();
  expect(session.seek).toHaveBeenLastCalledWith(media);
  expect(usePlayerStore.getState().time).toBe(at);
  expect(play.mock.contexts.filter(el => el === player.element())).toHaveLength(1);
  // Looking at the other side and back doesn't try the file again.
  const stream = player.element();
  await draw(side === "before" ? "after" : "before");
  await draw(side);
  expect(player.element()).toBe(stream);
  expect(container.querySelector(`video[src="/${side}.mp4"]`)).toBeNull();
});

it("has the sections of a cleared file ready before its side is chosen, without moving the playhead", async () => {
  const { draw, fails } = await pairOfFiles(async () => new Response(null, { status: 404 }));
  await draw("after");
  await act(() => player.seek(7));
  const shown = player.element(), parked = container.querySelector<HTMLVideoElement>('video[src="/before.mp4"]')!;
  await fails(parked);
  expect(container.querySelector('video[src="/before.mp4"]')).toBeNull();
  expect([player.element(), usePlayerStore.getState().time]).toEqual([shown, 7]);
  await draw("before");
  expect(player.element()!.hasAttribute("src")).toBe(false);
});

it.each([
  ["the file is there", async () => new Response(null, { status: 200 })],
  ["the engine can't be reached", async () => { throw new TypeError("Failed to fetch"); }],
])("still offers Retry for a file of a comparison that won't load when %s", async (_why, answer) => {
  const { draw, fails, open } = await pairOfFiles(answer);
  await draw("before");
  const file = player.element()!;
  await fails(file, 2);
  expect(buttonByText("Retry")).toBeUndefined();
  await fails(file, 1);
  expect(buttonByText("Retry")).toBeDefined();
  expect(player.element()).toBe(file);
  expect(open).not.toHaveBeenCalled();
});

it("keeps the lanes through the gap between a new working version and its timeline, then holds their stills", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(84);
  const noop = () => {};
  await show(<MemoryRouter><CutPreview simple={{ marks: [] }} workingCache={{ cache: { state: "uncached" }, startCache: noop }}
    active hasCut spot={0} autoPlaySource={false} onRetryDraft={noop} onMedia={noop} /></MemoryRouter>);
  const originals = [...container.querySelectorAll<HTMLImageElement>(".timeline-filmstrip img")];
  expect(originals).toHaveLength(2);
  await act(() => { originals.forEach(img => img.dispatchEvent(new Event("load"))); });

  // Until the new head's timeline is read the lanes aren't built again: the stills stay as they were.
  const project = { ...data.project, head: "next" };
  await act(() => useProjectStore.setState({ current: { ...data, project } }));
  const held = () => container.querySelector(".filmstrip-held");
  expect(held()).toBeNull();
  expect([...container.querySelectorAll(".timeline-filmstrip img")]).toEqual(originals);
  await act(() => useProjectStore.setState({ current: { ...data, project, timeline: { ...data.timeline!, version: "next" } } }));
  expect(held()?.querySelector("img")).toBe(originals[0]);
  const replacements = [...container.querySelectorAll<HTMLImageElement>(".timeline-filmstrip > div:not(.filmstrip-held) img")];
  expect(replacements).toHaveLength(2);
  await act(() => { replacements.forEach(img => img.dispatchEvent(new Event("load"))); });
  expect(held()?.hasAttribute("data-leaving")).toBe(true);

  await act(() => useProjectStore.setState({ current: { ...data, project: { ...project, head: "empty" },
    timeline: { ...data.timeline!, version: "empty", tracks: [] } } }));
  expect(held()?.hasAttribute("data-leaving")).toBe(true);
  expect(container.querySelector(".timeline-filmstrip > div:not(.filmstrip-held) img")).toBeNull();
});

function drawPlayerFormat(source?: ProjectData["media"][number], mode?: "basic" | "review") {
  const noop = () => {};
  return show(<MemoryRouter><CutPreview simple={{ marks: [], reviewMarks: mode === "review" ? [] : undefined }}
    workingCache={{ cache: { state: "ready", url: "/edit.mp4" }, startCache: noop }} active hasCut source={source} spot={0} autoPlaySource={false}
    onRetryDraft={noop} onMedia={noop} /></MemoryRouter>);
}

it("fits the monitor to the video window and places play, speed, and full screen just below it", async () => {
  const style = document.createElement("style");
  style.textContent = (await import("../workspace.css?inline")).default;
  document.head.append(style);
  onTestFinished(() => style.remove());

  vi.spyOn(api, "sourceCache").mockResolvedValue({ state: "ready", fileKey: "source" });
  const examples: { aspect: number; markup: string; fillsMonitor: boolean; expanded?: boolean }[] = [];
  for (const [aspect, width, height] of [["16:9", 1920, 1080], ["9:16", 1080, 1920], ["1:1", 1080, 1080]] as const) {
    const settings = { ...data.project.settings, width, height, aspect };
    await act(() => useProjectStore.setState({ current: { ...data, project: { ...data.project, settings } } }));
    for (const mode of ["source", "basic", "review"] as const) {
      if (mode === "source") await drawPlayerFormat({ ...data.media[0]!, width, height }, "review");
      else await drawPlayerFormat(undefined, mode);
      expect(!!container.querySelector(".monitor-source")).toBe(mode === "source");
      expect(container.querySelector(".watch-viewport > .review-bar")).toBeTruthy();
      expect(!!container.querySelector(".review-bar-footer")).toBe(mode === "review");
      const size = getComputedStyle(container.querySelector(".watch-monitor")!);
      examples.push({ aspect: width / height, markup: container.innerHTML,
        fillsMonitor: size.width === "100%" && size.height === "100%" });
      if (mode === "basic") continue;
      await click(labeled("Full screen"));
      expect(labeled("Full video scrubber")).toBeTruthy();
      examples.push({ aspect: width / height, markup: container.innerHTML, fillsMonitor: true, expanded: true });
      await click(labeled("Exit full screen"));
      expect(labeled(mode === "review" ? "Review bar" : "Full video scrubber")).toBeTruthy();
    }
  }
  if (process.platform === "darwin") {
    const { checkPlayerLayout } = await import("../../test/playerLayout");
    checkPlayerLayout(examples);
  }
  for (const example of examples) {
    if (example.expanded) continue;
    expect(example.fillsMonitor, `Monitor fits picture at aspect ${example.aspect}`).toBe(false);
  }
}, 120_000);

it.each([true, false])("never flashes an older picture on repeated forward skips (playing: %s)", async playing => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  await drawPlayerFormat();
  const video = container.querySelector<HTMLVideoElement>(".watch-monitor video")!;
  const seeking = vi.spyOn(video, "seeking", "get").mockReturnValue(false);
  Object.defineProperties(video, { readyState: { value: 4 }, videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
  await act(async () => {
    video.dispatchEvent(new Event("loadeddata"));
    video.dispatchEvent(new Event("pause"));
    if (playing) await video.play();
    video.currentTime = 3;
    video.dispatchEvent(new Event(playing ? "timeupdate" : "seeked"));
  });
  expect(usePlayerStore.getState().playing).toBe(playing);
  for (const target of [4, 5]) {
    // WebKit marks the seek synchronously, but the seeking event arrives after the shortcut's render.
    seeking.mockReturnValue(true);
    await act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
    expect(video.currentTime).toBe(target);
    expect(container.querySelector(".monitor-load-held")).toBeNull();
    await act(() => { video.dispatchEvent(new Event("seeking")); });
    expect(container.querySelector(".monitor-load-held")).toBeNull();
    seeking.mockReturnValue(false);
    await act(() => { video.dispatchEvent(new Event("seeked")); });
    expect(video.paused).toBe(!playing);
  }
});

it("shares the paused frame with the loading overlay when both need the same picture", async () => {
  const frames = vi.fn<typeof fetch>(() => new Promise(() => {}));
  vi.stubGlobal("fetch", frames);
  await drawPlayerFormat();
  const controller = new AbortController();
  try {
    const sharp = interactiveFrameUrl(cutFrameUrl(data.project, data.timeline, 1, true, true))!;
    void fetchFrame(sharp, controller.signal).catch(() => {});
    await act(() => labeled("Position in the video").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(container.querySelector('img[alt="Selected edit frame"]')).toBeTruthy();
    // The still the monitor opened on is given up with its moment.
    const requests = frames.mock.calls.filter(([url, init]) => new URL(String(url)).searchParams.get("view") === "monitor" && !init!.signal!.aborted);
    expect(requests.map(([url]) => String(url))).toEqual([sharp]);
    controller.abort();
    // The paused frame still needs the same response.
    expect(requests[0]![1]!.signal!.aborted).toBe(false);
  } finally { controller.abort(); }
});

it("uses the full monitor for landscape and fits the picture to the project or selected source", async () => {
  vi.spyOn(api, "sourceCache").mockResolvedValue({ state: "ready", fileKey: "source" });
  const expectMonitor = (aspect: number, landscape: boolean) => {
    const monitor = container.querySelector<HTMLElement>(".watch-monitor")!;
    const viewport = container.querySelector<HTMLElement>(".watch-viewport")!;
    expect(Number(viewport.style.getPropertyValue("--picture-aspect"))).toBe(aspect);
    expect(monitor.hasAttribute("data-landscape")).toBe(landscape);
  };
  const frames = vi.fn<typeof fetch>(() => new Promise(() => {}));
  vi.stubGlobal("fetch", frames);
  const frame = () => {
    expect(container.querySelector('img[alt="Selected edit frame"]')).toBeTruthy();
    const selected = frames.mock.calls.map(([url]) => new URL(String(url)).searchParams)
      .findLast(params => params.get("view") === "monitor" && params.get("priority") === "interactive");
    expect(selected).toBeDefined();
    return selected!;
  };
  await drawPlayerFormat();
  expectMonitor(16 / 9, true);
  await act(() => labeled("Position in the video").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(frame().get("format")).toBe("1920x1080@30");
  const selected = frame().get("frame");
  const settings = { ...data.project.settings, width: 1080, height: 1920, aspect: "9:16" as const };
  await act(() => useProjectStore.setState({ current: { ...data, project: { ...data.project, settings } } }));
  expectMonitor(9 / 16, false);
  expect([frame().get("format"), frame().get("frame")]).toEqual(["1080x1920@30", selected]);

  await drawPlayerFormat({ ...data.media[0]!, width: 1000, height: 1000 });
  expectMonitor(1, false);
  await drawPlayerFormat({ ...data.media[0]!, width: undefined, height: undefined });
  const video = container.querySelector<HTMLVideoElement>(".watch-monitor video")!;
  Object.defineProperties(video, { videoWidth: { value: 1280 }, videoHeight: { value: 720 }, duration: { value: 60 } });
  await act(() => video.dispatchEvent(new Event("loadedmetadata")));
  expectMonitor(16 / 9, true);
  await drawPlayerFormat();
  expectMonitor(9 / 16, false);
});

it("moves the clock and the timeline as the video plays", async () => {
  const noop = () => {};
  await show(<MemoryRouter><CutPreview simple={{ marks: [] }} workingCache={{ cache: undefined, startCache: noop }} active hasCut spot={0} autoPlaySource={false}
    onRetryDraft={noop} onMedia={noop} /></MemoryRouter>);
  for (let i = 1; i <= 60; i++) await act(() => usePlayerStore.getState().setTime(i / 60));
  expect(container.querySelector('[role="slider"]')?.getAttribute("aria-valuenow")).toBe("1");
  expect(container.querySelector(".monitor-clock strong")?.textContent).toBe("0:01");
});

it("uses a newly finished source proxy as soon as the engine publishes it", async () => {
  const source = data.media[0]!;
  const cache = vi.spyOn(api, "sourceCache").mockResolvedValueOnce({ state: "caching" })
    .mockResolvedValue({ state: "ready", fileKey: "finished" });
  const noop = () => {};
  vi.useFakeTimers();
  try {
    await show(<MemoryRouter><CutPreview simple={{ marks: [] }} workingCache={{ cache: undefined, startCache: noop }}
      active source={source} autoPlaySource={false} hasCut={false} spot={0}
      onRetryDraft={noop} onMedia={noop} /></MemoryRouter>);
    await act(() => dispatchWsEvent({ type: "media.previewReady", projectId: data.id, mediaId: source.id }));
    expect(cache).toHaveBeenCalledTimes(2);
    expect(container.querySelector<HTMLVideoElement>("video")?.src).toBe(api.sourceCacheUrl(source.id, "finished"));
    await showMonitorPicture();
    expect(container.querySelector<HTMLVideoElement>(".timeline-track video")?.src).toBe(api.sourceCacheUrl(source.id, "finished"));
  } finally { vi.useRealTimers(); }
});

it("keeps a playing source on its file while preparing the newly selected preview resolution", async () => {
  const source = data.media[0]!;
  const cache = vi.spyOn(api, "sourceCache")
    .mockResolvedValueOnce({ state: "ready", fileKey: "old" })
    .mockResolvedValueOnce({ state: "caching" })
    .mockResolvedValueOnce({ state: "caching" })
    .mockResolvedValueOnce({ state: "uncached" })
    .mockResolvedValueOnce({ state: "ready", fileKey: "new" });
  const noop = () => {};
  vi.useFakeTimers();
  try {
    await show(<MemoryRouter><CutPreview simple={{ marks: [] }} workingCache={{ cache: undefined, startCache: noop }}
      active source={source} autoPlaySource={false} hasCut={false} spot={0}
      onRetryDraft={noop} onMedia={noop} /></MemoryRouter>);
    const video = () => container.querySelector<HTMLVideoElement>("video")!;
    const first = video();
    expect(first.src).toBe(api.sourceCacheUrl(source.id, "old"));
    await act(async () => { first.dispatchEvent(new Event("play")); });
    await act(async () => { dispatchWsEvent({ type: "render.settings.updated" }); });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(cache.mock.calls).toEqual([false, false, true, false, true].map(prepare => [source.id, prepare]));
    expect(video()).toBe(first);
    await act(async () => { first.dispatchEvent(new Event("pause")); });
    expect(video().src).toBe(api.sourceCacheUrl(source.id, "new"));
    await show(null);
  } finally { vi.useRealTimers(); }
});

it("keeps plain L and Shift+L for playback speed with a to-do card open: the card has no Later", async () => {
  const noop = () => {};
  const add = vi.fn(), revise = vi.fn();
  usePlayerStore.setState({ rate: 1 });
  const pressKey = (key: string, init: KeyboardEventInit = {}) =>
    act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });

  // CutPreview mounts BEFORE ReviewActions (just like SimpleWorkspace) with playable media.
  await show(<MemoryRouter>
    <CutPreview simple={{ marks: [] }} workingCache={{ cache: { state: "ready", url: "/before.mp4" }, startCache: noop }}
      active hasCut spot={0} autoPlaySource={false} onRetryDraft={noop} onMedia={noop} />
    <ReviewActions lead={<button type="button" data-key="A" onClick={add}>Add</button>} revise={revise} />
  </MemoryRouter>);

  // From pause L plays at 1×; while playing it speeds up.
  vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
  await pressKey("l");
  const faster = usePlayerStore.getState().rate;
  expect(faster).toBeGreaterThan(1);
  expect(revise).not.toHaveBeenCalled();
  await pressKey("L", { shiftKey: true });
  expect(usePlayerStore.getState().rate).toBeLessThan(faster);
  await show(null);
});

it("shows an export again after a reload or restart, saves it to the destination chosen before, and releases it", async () => {
  const owner = "5b0f0c52-6d0f-4f0e-9a52-3f1f7a1f0c11";
  const kept: Render = { ...data.renders[0]!, id: "kept-export", version: data.project.head!, kind: "export", quality: "preview", range: { start: 0, end: 4 },
    exportOptions: { height: 480 }, projectSettings: data.project.settings, state: "running", progress: 0.42,
    export: { owner, name: "Interview final.mp4", ticket: 31, path: "/chosen/Interview final.mp4" } };
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [kept] });
  const request = vi.spyOn(api, "requestRender");
  const choose = vi.spyOn(desktop, "chooseVideoExport");
  let state: Render = kept;
  vi.spyOn(api, "render").mockImplementation(async () => {
    if (state.state === "queued") throw new TypeError("Failed to fetch");
    return { render: state };
  });
  const release = vi.spyOn(api, "releaseRender").mockResolvedValue();
  const discard = vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  const save = vi.spyOn(desktop, "finishVideoExport").mockResolvedValue("/chosen/Interview final.mp4");
  await act(() => resumeExports());
  await act(() => resumeExports());
  await show(<ExportSheet hasCut onClose={() => {}} />);
  expect(container.textContent).toContain("Exporting · 42%");
  expect(container.querySelector("progress")!.getAttribute("aria-label")).toBe("Export progress for Interview final.mp4");
  expect(container.querySelector(".export-progress-meta")!.textContent).toMatch(/ × 480 · .*Compressed/);
  expect(button("Cancel export")).toBeDefined();
  // The engine restarting mid-export is not a failure.
  state = { ...kept, state: "queued" };
  await act(() => new Promise(resolve => setTimeout(resolve, 900)));
  expect(container.textContent).toContain("Exporting · 42%");
  state = { ...kept, state: "done", progress: 1, path: "kept-export.mp4" };
  await act(async () => { await vi.waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith(31, api.renderFileUrl(kept.id)), { timeout: 2500 }); });
  await act(async () => { await vi.waitFor(() => expect(release).toHaveBeenCalledExactlyOnceWith(kept.id, owner)); });
  expect(button("Show in folder")).toBeDefined();
  expect(request).not.toHaveBeenCalled();
  expect(choose).not.toHaveBeenCalled();
  expect(desktop.keepVideoExport).not.toHaveBeenCalled();
  expect(discard).not.toHaveBeenCalledWith(31);
});

it("chooses the MP4 destination before requesting a current-format render, then automatically saves that exact version", async () => {
  const render: Render = { ...data.renders[0]!, id: "final", version: data.project.head!, kind: "full", quality: "delivery", range: null, state: "running" };
  const choose = vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue(null);
  const start = vi.spyOn(api, "requestRender").mockResolvedValue({ render });
  const keep = vi.mocked(desktop.keepVideoExport);
  const poll = vi.spyOn(api, "render").mockResolvedValue({ render: { ...render, state: "done" } });
  let finishSave!: (path: string) => void;
  const save = vi.spyOn(desktop, "finishVideoExport").mockImplementation(() => new Promise(resolve => { finishSave = resolve; }));
  const openUrl = vi.spyOn(desktop, "openUrl").mockResolvedValue();
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  await show(<><ExportSheet hasCut onClose={() => {}} /><ExportStarNotice /></>);
  await click(exportButton()!);
  expect(choose).toHaveBeenCalledWith(expect.stringMatching(/\.mp4$/));
  expect(start).not.toHaveBeenCalled();
  expect(button("Star on GitHub")).toBeUndefined();
  choose.mockResolvedValue({ ticket: 17, path: "/chosen/cut.mp4" });
  await click(exportButton()!);
  expect(start).toHaveBeenCalledWith(PRJ, { version: data.project.head, kind: "full", quality: "delivery", owner: expect.any(String),
    export: { name: expect.stringMatching(/\.mp4$/), ticket: 17, path: "/chosen/cut.mp4" } });
  expect(keep).toHaveBeenCalledExactlyOnceWith(17);
  expect(save).not.toHaveBeenCalled();
  const nextProject = { ...data, id: "other", project: { ...data.project, id: "other", head: "other-cut" } };
  await act(() => useProjectStore.setState({ current: nextProject }));
  expect(exportButton()).not.toBeNull();
  await act(async () => { await vi.waitFor(() => expect(save).toHaveBeenCalledWith(17, api.renderFileUrl(render.id)), { timeout: 1500 }); });
  expect(poll).toHaveBeenCalledWith(render.id);
  expect(button("Star on GitHub")).toBeUndefined();
  await act(async () => finishSave("/chosen/cut.mp4"));
  expect(button("Star on GitHub")).toBeDefined();
  expect(openUrl).not.toHaveBeenCalled();
  await click(button("Star on GitHub")!);
  expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://github.com/Forward-Future/scarlet");
  expect(button("Star on GitHub")).toBeUndefined();
  expect(button("Show in folder")).toBeUndefined();
  await act(() => useProjectStore.setState({ current: data }));
  const reveal = vi.spyOn(desktop, "revealPath").mockResolvedValue();
  await click(button("Show in folder")!);
  expect(reveal).toHaveBeenCalledWith("/chosen/cut.mp4");
});

it("offers a star after a successful save and remembers the invitation across exports and restarts", async () => {
  const render: Render = { ...data.renders[0]!, version: data.project.head!, kind: "full", quality: "delivery", range: null, state: "done" };
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 8, path: "/chosen/cut.mp4" });
  vi.spyOn(api, "requestRender").mockResolvedValue({ render });
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "finishVideoExport").mockRejectedValueOnce(new Error("Save failed")).mockResolvedValue("/chosen/cut.mp4");
  await show(<><ExportSheet hasCut onClose={() => {}} /><ExportStarNotice /></>);
  await click(exportButton()!);
  expect(container.textContent).toContain("Save failed");
  expect(button("Star on GitHub")).toBeUndefined();
  await click(button("Retry")!);
  await click(labeled("Dismiss GitHub invitation"));
  await click(exportButton()!);
  expect(button("Star on GitHub")).toBeUndefined();
  await act(() => useUiStore.setState({ exportStarNotice: "unseen" }));
  await click(exportButton()!);
  expect(button("Star on GitHub")).toBeUndefined();
});

it("discards the chosen destination on failure or cancellation, and retries from the current edit", async () => {
  const choose = vi.spyOn(desktop, "chooseVideoExport").mockResolvedValueOnce({ ticket: 8, path: "/chosen/cut.mp4" }).mockResolvedValueOnce({ ticket: 9, path: "/chosen/cut.mp4" });
  const render: Render = { ...data.renders[0]!, id: "final", version: data.project.head!, kind: "full", quality: "delivery", range: null, state: "failed", error: "Disk full" };
  const request = vi.spyOn(api, "requestRender").mockResolvedValueOnce({ render }).mockResolvedValueOnce({ render: { ...render, state: "running" } });
  const release = vi.spyOn(api, "releaseRender").mockResolvedValue();
  const discard = vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  const save = vi.spyOn(desktop, "finishVideoExport");
  await show(<><ExportSheet hasCut onClose={() => {}} /><ExportStarNotice /></>);
  await click(exportButton()!);
  expect(container.textContent).toContain("Disk full");
  expect(discard).toHaveBeenCalledWith(8);
  await click(button("Retry")!);
  await click(button("Cancel export")!);
  expect(release).toHaveBeenCalledWith(render.id, request.mock.calls[1]![1].owner);
  await act(async () => { await vi.waitFor(() => expect(discard).toHaveBeenCalledWith(9), { timeout: 1500 }); });
  expect(request).toHaveBeenCalledTimes(2);
  expect(choose).toHaveBeenCalledTimes(2);
  expect(save).not.toHaveBeenCalled();
  expect(button("Star on GitHub")).toBeUndefined();
});

it("keeps the destination untouched if the cut changes while choosing where to export", async () => {
  vi.spyOn(desktop, "chooseVideoExport").mockImplementation(async () => {
    useProjectStore.setState({ current: { ...data, project: { ...data.project, head: "restored" } } });
    return { ticket: 12, path: "/chosen/cut.mp4" };
  });
  const discard = vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  const request = vi.spyOn(api, "requestRender");
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(exportButton()!);
  expect(request).not.toHaveBeenCalled();
  expect(discard).toHaveBeenCalledWith(12);
});

it("labels a saved file from an earlier edit and still exports the current video", async () => {
  const choose = vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 8, path: "/chosen/cut.mp4" });
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "finishVideoExport").mockResolvedValue("/chosen/cut.mp4");
  const reveal = vi.spyOn(desktop, "revealPath").mockResolvedValue();
  const earlierEdit = () => container.querySelector('[role="status"]')?.textContent?.includes("Earlier version");
  const request = vi.spyOn(api, "requestRender").mockImplementation(async (_id, body) => ({ render: {
    ...data.renders[0]!, id: "final", version: body.version!, kind: "full", quality: "delivery", range: null, state: "done" } }));
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(exportButton()!);
  await act(async () => { await vi.waitFor(() => expect(button("Show in folder")).toBeDefined()); });
  expect(button("Close")).toBeDefined();
  expect(earlierEdit()).toBe(false);
  // The saved file is still available if the edit changes while the sheet is open.
  const earlier = buildDb().timelines.ver_2!;
  expect(timelineDuration(earlier)).not.toBe(timelineDuration(data.timeline!));
  const edited = { ...data, project: { ...data.project, head: "ver_4" }, timeline: { ...earlier, version: "ver_4" } };
  await act(async () => useProjectStore.setState({ current: edited }));
  expect(earlierEdit()).toBe(true);
  await click(button("Show in folder")!);
  expect(reveal).toHaveBeenCalledWith("/chosen/cut.mp4");
  expect(button("Close")).toBeUndefined();
  expect(button("Cancel")).toBeDefined();
  expect(button("Timeline")).toBeDefined();
  expect(container.querySelector('[role="alert"]')?.textContent ?? "").toBe("");
  // Cancelling the chooser leaves the last successful file available.
  choose.mockResolvedValueOnce(null);
  await click(exportButton()!);
  expect(request).toHaveBeenCalledTimes(1);
  expect(earlierEdit()).toBe(true);
  await show(null);
  await show(<ExportSheet hasCut onClose={() => {}} />);
  expect(earlierEdit()).toBe(true);
  // A range picked from here starts as the whole of the video as it is now.
  await click(buttonByText("Custom")!);
  expect(Number(container.querySelector<HTMLInputElement>("#export-end")!.value.split(":")[1])).toBeCloseTo(timelineDuration(earlier), 1);
  await click(buttonByText("Whole video")!);
  // Export is live and takes the newest version.
  expect(exportButton()!.disabled).toBe(false);
  await click(exportButton()!);
  expect(request).toHaveBeenLastCalledWith(PRJ, expect.objectContaining({ version: "ver_4" }));
  await act(async () => { await vi.waitFor(() => expect(button("Show in folder")).toBeDefined()); });
  expect(earlierEdit()).toBe(false);
  // Changes to the project settings distinguish exports even when the timeline version is the same.
  await act(async () => useProjectStore.setState({ current: { ...edited, project: { ...edited.project, settings: { ...edited.project.settings, width: 1280 } } } }));
  expect(earlierEdit()).toBe(true);
  // Back on the version exported first, the newest export is still available as an earlier edit.
  await act(async () => useProjectStore.setState({ current: data }));
  expect(earlierEdit()).toBe(true);
});

it("asks for the file's name once, in the system's Save dialog, which opens on the project's name", async () => {
  const picked = { ticket: 5, path: "/Users/me/Movies/What's next? <final> | v2.mp4" };
  const choose = vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue(picked);
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  const render: Render = { ...data.renders[0]!, id: "final", version: data.project.head!, kind: "full", quality: "delivery", range: null, state: "done" };
  const request = vi.spyOn(api, "requestRender").mockResolvedValue({ render });
  vi.spyOn(desktop, "finishVideoExport").mockRejectedValue(new Error("Disk full"));
  await show(<ExportSheet hasCut onClose={() => {}} />);
  // The sheet has no box for the name and no row for the folder: destination tabs, direct video controls, and live footer specs.
  expect([...container.querySelectorAll('[role="tab"]')].map(tab => tab.textContent)).toEqual(["Video", "Captions", "Timeline", "YouTube"]);
  // The range starts on the whole video, by that name.
  expect(container.querySelector('#export-range button[aria-pressed="true"]')!.textContent).toBe("Whole video");
  expect(container.querySelector(".export-footer-meta")!.textContent).toMatch(/^\d+ × \d+ · [\d.]+ fps · /);
  expect(container.querySelector("form input, #export-folder")).toBeNull();
  expect(exportButton()!.textContent).toBe("Export");
  await click(exportButton()!);
  // The dialog opens on the project's name, with nothing of the version in it.
  expect(choose).toHaveBeenCalledExactlyOnceWith(`${data.project.name}.mp4`);
  // The name given there is the file's, whatever characters the system allowed in it.
  expect(request).toHaveBeenCalledWith(PRJ, expect.objectContaining({ export: { name: "What's next? <final> | v2.mp4", ...picked } }));
  // The export failed. The button retries, and the dialog asks where to save again.
  expect(container.textContent).toContain("Disk full");
  expect(exportButton()!.textContent).toBe("Retry");
  expect(exportButton()!.disabled).toBe(false);
  // Timeline saves a folder, named for the project, for finishing the video in another app.
  await click(buttonByText("Timeline")!);
  expect(exportButton()!.textContent).toBe("Export");
  await click(exportButton()!);
  expect(choose).toHaveBeenLastCalledWith(data.project.name);
});

it("estimates all three export sizes for the selected resolution and valid time range", async () => {
  const settings = { ...data.project.settings, width: 3840, height: 2160, fps: 30 };
  useProjectStore.setState({ current: { ...data, project: { ...data.project, settings } } });
  await show(<ExportSheet hasCut initialRange={{ start: 2, end: 12 }} onClose={() => {}} />);
  const sizes = () => [...container.querySelectorAll("#export-quality button small")].map(el => el.textContent);
  const setEnd = (value: string) => act(() => {
    const field = container.querySelector<HTMLInputElement>("#export-end")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(sizes()).toEqual(["≈ 4.2 MB", "≈ 12.2 MB", "≈ 30.2 MB"]);
  await selectOption(container.querySelector<HTMLButtonElement>("#export-resolution")!, "1280 × 720");
  expect(sizes()).toEqual(["≈ 2.2 MB", "≈ 5.3 MB", "≈ 6.8 MB"]);
  await setEnd("0:02");
  expect(sizes()).toEqual(["—", "—", "—"]);
  await setEnd("0:07");
  expect(sizes()).toEqual(["≈ 1.1 MB", "≈ 2.7 MB", "≈ 3.4 MB"]);
  await click(buttonByText("Whole video")!);
  expect(sizes()).toEqual(["≈ 3.5 MB", "≈ 8.5 MB", "≈ 10.9 MB"]);
});

it("offers standard export resolutions from the short side for vertical, square and 4:5 projects", async () => {
  const cases: Array<[number, number, string[]]> = [
    [3840, 2160, ["Project · 3840 × 2160", "1920 × 1080", "1280 × 720", "854 × 480"]],
    [2160, 3840, ["Project · 2160 × 3840", "1080 × 1920", "720 × 1280", "480 × 854"]],
    [1080, 1920, ["Project · 1080 × 1920", "720 × 1280", "480 × 854"]],
    [2160, 2160, ["Project · 2160 × 2160", "1080 × 1080", "720 × 720", "480 × 480"]],
    [2160, 2700, ["Project · 2160 × 2700", "1080 × 1350", "720 × 900", "480 × 600"]],
    // An odd size reads as the render will make it: 480.5 px wide rounds to 481, then to an even 482.
    [482, 644, ["Project · 482 × 644", "482 × 642"]],
  ];
  const setSize = (width: number, height: number) => act(async () => useProjectStore.setState({
    current: { ...data, project: { ...data.project, settings: { ...data.project.settings, width, height } } },
  }));
  for (const [width, height, expected] of cases) {
    await setSize(width, height);
    await show(<ExportSheet hasCut onClose={() => {}} />);
    const options = await openOptions(container.querySelector<HTMLButtonElement>("#export-resolution")!);
    expect(options.map(o => o.textContent)).toEqual(expected);
    await show(null);
  }
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 5, path: "/chosen/vertical.mp4" });
  vi.spyOn(desktop, "finishVideoExport").mockResolvedValue("/chosen/vertical.mp4");
  const render: Render = { ...data.renders[0]!, id: "vertical-1080", version: data.project.head!, kind: "export", quality: "delivery", range: null, exportOptions: { height: 1920 }, state: "done" };
  const request = vi.spyOn(api, "requestRender").mockResolvedValue({ render });
  await setSize(2160, 3840);
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await selectOption(container.querySelector<HTMLButtonElement>("#export-resolution")!, "1080 × 1920");
  expect(container.querySelector(".export-footer-meta")?.textContent).toContain("1080 × 1920");
  await click(exportButton()!);
  expect(request).toHaveBeenCalledWith(PRJ, expect.objectContaining({ exportOptions: { height: 1920 } }));
});

it("shows the current audio track in the timeline export summary when a recording's selection changes", async () => {
  const cam = { ...data.media[0]!, name: "Interview.mov", audioStreams: [{ index: 0 }, { index: 1 }] };
  const timeline = { ...data.timeline!, tracks: [{ ...data.timeline!.tracks[0]!, clips: [mc("talk", cam.id, 0, 10, 0)] }] };
  useProjectStore.setState({ current: { ...data, media: [cam], timeline } });
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(buttonByText("Timeline")!);
  expect(container.textContent).toContain("“Interview.mov” has 2 audio tracks. Scarlet uses Track 1.");
  await act(async () => dispatchWsEvent({ type: "media.updated", projectId: PRJ, media: { ...cam, audioTrack: 1 } }));
  expect(container.textContent).toContain("Scarlet uses Track 2.");
});

it("offers processed WAV files only in the Timeline tab’s folded audio options", async () => {
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 7, path: "/Exports/Interview" });
  const handoff = vi.spyOn(api, "handoff").mockResolvedValue({ files: [], mediaBytes: 0 });
  vi.spyOn(desktop, "finishFolderExport").mockResolvedValue("/Exports/Interview");
  const audio = () => container.querySelector<HTMLInputElement>("#export-processed-audio");
  await show(<ExportSheet hasCut onClose={() => {}} />);
  expect(audio()).toBeNull();
  await click(buttonByText("Timeline")!);
  expect(audio()?.checked).toBe(false);
  const options = audio()!.closest("details")!;
  expect(options.open).toBe(false);
  await click(options.querySelector("summary")!);
  await click(audio()!);
  expect(audio()?.checked).toBe(true);
  await click(buttonByText("Captions")!);
  expect(audio()).toBeNull();
  await click(buttonByText("Video")!);
  expect(audio()).toBeNull();
  await click(buttonByText("Timeline")!);
  expect(audio()?.checked).toBe(true);
  expect(container.textContent).toContain("WAV");
  await click(exportButton()!);
  expect(handoff).toHaveBeenCalledExactlyOnceWith(PRJ, data.project.head, "/Exports/Interview", true, expect.any(AbortSignal));
});

it("leaves audio options out of a silent timeline", async () => {
  const timeline = { ...data.timeline!, tracks: data.timeline!.tracks.map(track => ({ ...track, muted: true })) };
  useProjectStore.setState({ current: { ...data, timeline } });
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(buttonByText("Timeline")!);
  expect(container.textContent).toContain("A copy of the footage");
  expect(container.textContent).toContain("open the Premiere XML file to trim picture and sound together");
  expect(container.textContent).toContain("OTIO drops clip links, zooms and volume");
  expect(container.textContent).not.toContain("To keep audio effects");
  expect(container.textContent).not.toContain("Audio options");
  expect(container.querySelector("#export-processed-audio")).toBeNull();
});

it("can cancel audio preparation before Scarlet starts writing the folder", async () => {
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 7, path: "/Exports/Interview" });
  const discard = vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  const save = vi.spyOn(desktop, "finishFolderExport");
  const handoff = vi.spyOn(api, "handoff").mockImplementation((_id, _version, _folder, _audio, signal) =>
    new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })));
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(buttonByText("Timeline")!);
  const box = container.querySelector<HTMLInputElement>("#export-processed-audio")!;
  await click(box.closest("details")!.querySelector("summary")!);
  await click(box);
  await click(exportButton()!);
  expect(container.textContent).toContain("Preparing audio…");
  await click(buttonByText("Cancel export")!);
  expect(handoff.mock.calls[0]![4]?.aborted).toBe(true);
  expect(discard).toHaveBeenCalledExactlyOnceWith(7);
  expect(save).not.toHaveBeenCalled();
  expect(useExports.getState().jobs[PRJ]).toBeUndefined();
});

it("offers a folder for another app under Timeline, saying what it holds and what doesn't carry over", async () => {
  const choose = vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 7, path: "/Users/me/Exports/Interview" });
  const handoff = vi.spyOn(api, "handoff").mockResolvedValue({ files: [{ path: "Interview.fcpxml", text: "<fcpxml/>" }], mediaBytes: 0 });
  const save = vi.spyOn(desktop, "finishFolderExport").mockResolvedValue("/Users/me/Exports/Interview");
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(buttonByText("Timeline")!);
  // The video's own settings go; the folder's contents come instead.
  expect(container.querySelector("#export-range")).toBeNull();
  expect(container.querySelector("#export-resolution")).toBeNull();
  expect(container.textContent).toContain("A folder for finishing the video in DaVinci Resolve, Final Cut Pro or Premiere Pro.");
  expect(container.textContent).toContain("A copy of the footage");
  expect(container.textContent).toContain("open the Premiere XML file to trim picture and sound together");
  expect(container.textContent).toContain("OTIO drops clip links, zooms and volume");
  expect(container.textContent).toContain("To keep audio effects, include processed audio below");
  expect(container.textContent).toContain("FCPXML · Premiere XML · OTIO");
  await click(exportButton()!);
  expect(choose).toHaveBeenCalledExactlyOnceWith(data.project.name);
  expect(handoff).toHaveBeenCalledExactlyOnceWith(PRJ, data.project.head, "/Users/me/Exports/Interview");
  expect(save).toHaveBeenCalledExactlyOnceWith(7, [{ path: "Interview.fcpxml", text: "<fcpxml/>" }]);
  expect(container.textContent).toContain("Interview");
  expect(buttonByText("Show in folder")).toBeTruthy();
});

it("closes Export automatically when a folder, video, or caption export finishes, shows a single completion notice, and keeps the last file on reopen", async () => {
  const choose = vi.spyOn(desktop, "chooseVideoExport");
  const handoff = vi.spyOn(api, "handoff").mockResolvedValue({ files: [{ path: "Interview.fcpxml", text: "<fcpxml/>" }], mediaBytes: 0 });
  const saveFolder = vi.spyOn(desktop, "finishFolderExport").mockResolvedValue("/Users/me/Exports/Interview");
  const saveFile = vi.spyOn(desktop, "finishVideoExport");
  const reveal = vi.spyOn(desktop, "revealPath").mockResolvedValue();
  const render: Render = { ...data.renders[0]!, id: "final", version: data.project.head!, kind: "full", quality: "delivery", range: null, state: "done" };
  vi.spyOn(api, "requestRender").mockResolvedValue({ render });
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();

  let open = true;
  const onClose = vi.fn(() => { open = false; });
  const draw = () => show(<>{open && <ExportSheet hasCut onClose={onClose} />}<ExportStarNotice /></>);

  // 1. Resolve / Final Cut / Premiere folder export closes the dialog and shows the completion notice.
  choose.mockResolvedValueOnce({ ticket: 7, path: "/Users/me/Exports/Interview" });
  await draw();
  await click(buttonByText("Timeline")!);
  await click(exportButton()!);
  expect(handoff).toHaveBeenCalledTimes(1);
  expect(saveFolder).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
  await draw();
  expect(container.querySelector("dialog[open]")).toBeNull();
  const notices = () => container.querySelectorAll('aside[aria-label="Export complete"]');
  expect(notices()).toHaveLength(1);
  expect(notices()[0]!.textContent).toContain("Exported for Resolve, Final Cut or Premiere");
  expect(notices()[0]!.textContent).toContain("Interview");
  expect(button("Star on GitHub")).toBeUndefined();
  await click(buttonByText("Show in folder")!);
  expect(reveal).toHaveBeenCalledWith("/Users/me/Exports/Interview");
  await click(labeled("Dismiss export notice"));
  expect(notices()).toHaveLength(0);

  // Re-opening Export later keeps it open and still shows the last exported folder (and Earlier version after changes).
  open = true;
  onClose.mockClear();
  await draw();
  expect(onClose).not.toHaveBeenCalled();
  expect(container.querySelector("dialog[open]")?.textContent).toContain("Interview");
  expect(buttonByText("Show in folder")).toBeTruthy();
  // Switching between Timeline and Video stays available once this version is exported.
  await click(buttonByText("Timeline")!);
  await click(buttonByText("Video")!);
  expect(container.querySelector("#export-range")).not.toBeNull();

  // 2. MP4 export closes the dialog and combines completion + Star on GitHub into a single notice strip.
  choose.mockResolvedValueOnce({ ticket: 8, path: "/Users/me/Movies/Interview.mp4" });
  saveFile.mockResolvedValueOnce("/Users/me/Movies/Interview.mp4");
  await click(exportButton()!);
  expect(onClose).toHaveBeenCalledTimes(1);
  await draw();
  expect(container.querySelector("dialog[open]")).toBeNull();
  expect(notices()).toHaveLength(1);
  expect(notices()[0]!.textContent).toContain("Video exported");
  expect(notices()[0]!.textContent).toContain("Interview.mp4");
  expect(buttonByText("Show in folder")).toBeTruthy();
  expect(button("Star on GitHub")).toBeDefined();
  reveal.mockRejectedValueOnce(new Error("Folder moved"));
  await click(buttonByText("Show in folder")!);
  expect(notices()[0]!.textContent).toContain("Folder moved");
  await click(labeled("Dismiss GitHub invitation"));
  expect(notices()).toHaveLength(0);

  // 3. Caption export closes the dialog and shows the captions completion notice.
  open = true;
  onClose.mockClear();
  await draw();
  choose.mockResolvedValueOnce({ ticket: 9, path: "/Users/me/Captions/Interview.srt" });
  saveFile.mockResolvedValueOnce("/Users/me/Captions/Interview.srt");
  await click(buttonByText("Captions")!);
  await click(exportButton()!);
  expect(onClose).toHaveBeenCalledTimes(1);
  await draw();
  expect(container.querySelector("dialog[open]")).toBeNull();
  expect(notices()).toHaveLength(1);
  expect(notices()[0]!.textContent).toContain("Captions exported");
  expect(notices()[0]!.textContent).toContain("Interview.srt");
  expect(buttonByText("Show in folder")).toBeTruthy();
  expect(button("Star on GitHub")).toBeUndefined();
});

it("keeps Export open when an export fails, the save dialog is cancelled, or a running export is cancelled", async () => {
  const choose = vi.spyOn(desktop, "chooseVideoExport");
  const discard = vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  const render: Render = { ...data.renders[0]!, id: "stay-open", version: data.project.head!, kind: "full", quality: "delivery", range: null, state: "done" };
  const request = vi.spyOn(api, "requestRender").mockResolvedValue({ render });
  const save = vi.spyOn(desktop, "finishVideoExport");
  const onClose = vi.fn();

  await show(<><ExportSheet hasCut onClose={onClose} /><ExportStarNotice /></>);
  // Cancelling the Save dialog keeps the sheet open and shows no completion notice.
  choose.mockResolvedValueOnce(null);
  await click(exportButton()!);
  expect(onClose).not.toHaveBeenCalled();
  expect(container.querySelector('aside[aria-label="Export complete"]')).toBeNull();

  // Failure keeps the sheet open so the editor sees the error and Retry.
  choose.mockResolvedValueOnce({ ticket: 10, path: "/chosen/cut.mp4" });
  save.mockRejectedValueOnce(new Error("Disk full"));
  await click(exportButton()!);
  expect(onClose).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Disk full");
  expect(button("Retry")).toBeDefined();
  expect(container.querySelector('aside[aria-label="Export complete"]')).toBeNull();

  // Even when a prior completed export exists on reopen, cancelling the Save dialog or cancelling a render stays open.
  useExports.setState({ jobs: { [PRJ]: { phase: "done", path: "/chosen/prior.mp4", context: fullRenderContext(data.project) } } });
  await show(null);
  onClose.mockClear();
  await show(<><ExportSheet hasCut onClose={onClose} /><ExportStarNotice /></>);
  expect(onClose).not.toHaveBeenCalled();

  choose.mockResolvedValueOnce(null);
  await click(exportButton()!);
  expect(onClose).not.toHaveBeenCalled();
  expect(container.textContent).toContain("prior.mp4");

  choose.mockResolvedValueOnce({ ticket: 11, path: "/chosen/next.mp4" });
  request.mockResolvedValueOnce({ render: { ...render, state: "running", progress: 0.25 } });
  await click(exportButton()!);
  await click(button("Cancel export")!);
  expect(onClose).not.toHaveBeenCalled();
  expect(container.textContent).toContain("prior.mp4");
  expect(discard).toHaveBeenCalled();
});

it.each(["an export it was reopened on", "the save dialog of a retry", "a retry"])("keeps Export open when cancelling %s gives the earlier export back, and closes for the next file saved", async cancelled => {
  const choose = vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 12, path: "/chosen/next.mp4" });
  const save = vi.spyOn(desktop, "finishVideoExport").mockResolvedValue("/chosen/next.mp4");
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  const render: Render = { ...data.renders[0]!, id: "next", version: data.project.head!, kind: "full", quality: "delivery", range: null, state: "running", progress: 0.25 };
  const request = vi.spyOn(api, "requestRender").mockResolvedValue({ render });
  const onClose = vi.fn();
  const reopen = async () => { await show(null); await show(<ExportSheet hasCut onClose={onClose} />); };
  useExports.setState({ jobs: { [PRJ]: { phase: "done", path: "/chosen/prior.mp4", context: fullRenderContext(data.project) } } });
  await reopen();
  if (cancelled === "an export it was reopened on") {
    await click(exportButton()!);
    await reopen();
  } else {
    request.mockResolvedValueOnce({ render: { ...render, state: "done" } });
    save.mockRejectedValueOnce(new Error("Disk full"));
    await click(exportButton()!);
    expect(container.textContent).toContain("Disk full");
    if (cancelled === "the save dialog of a retry") choose.mockResolvedValueOnce(null);
    await click(button("Retry")!);
  }
  if (cancelled !== "the save dialog of a retry") await click(button("Cancel export")!);
  expect(onClose).not.toHaveBeenCalled();
  expect(container.textContent).toContain("prior.mp4");

  await click(exportButton()!);
  await reopen();
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, renders: [{ ...render, state: "done" }] } })));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("switches between Video, Captions, Timeline, and YouTube tabs with click or arrow keys", async () => {
  await show(<ExportSheet hasCut onClose={() => {}} />);
  const tab = (name: string) => container.querySelector<HTMLButtonElement>(`#export-tab-${name}`)!;
  expect(tab("video").getAttribute("aria-selected")).toBe("true");
  await act(() => { tab("video").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  expect(tab("captions").getAttribute("aria-selected")).toBe("true");
  await act(() => { tab("captions").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  expect(tab("timeline").getAttribute("aria-selected")).toBe("true");
  await click(tab("video"));
  expect(tab("video").getAttribute("aria-selected")).toBe("true");
  expect(container.querySelector("#export-range")).not.toBeNull();
});

it("exports captions as a sidecar, keeps the range, and does not start a video render", async () => {
  const choose = vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 21, path: "/chosen/Interview.srt" });
  const request = vi.spyOn(api, "requestRender");
  const save = vi.spyOn(desktop, "finishVideoExport").mockResolvedValue("/chosen/Interview.srt");
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(buttonByText("Captions")!);
  expect([...container.querySelectorAll("#export-caption-format button")].map(b => b.textContent)).toEqual(["SubRip (.srt)", "WebVTT (.vtt)"]);
  expect(container.querySelector("#export-range")).not.toBeNull();
  expect(container.querySelector("#export-resolution")).toBeNull();
  expect(container.textContent).not.toContain("The timeline links to the original media");
  await click(buttonByText("Custom")!);
  await click(exportButton()!);
  expect(choose).toHaveBeenCalledWith(`${data.project.name}.srt`);
  expect(request).not.toHaveBeenCalled();
  const duration = snapToFrame(timelineDuration(data.timeline!), data.project.settings.fps);
  expect(save).toHaveBeenCalledWith(21, api.srtUrl(PRJ, data.project.head!, { trackId: "c1", start: 0, end: duration }));
});

it("disables caption export when the video has no caption track", async () => {
  const timeline = { ...data.timeline!, tracks: data.timeline!.tracks.filter(t => t.kind !== "caption") };
  await act(async () => useProjectStore.setState({ current: { ...data, timeline } }));
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(buttonByText("Captions")!);
  expect(exportButton()!.disabled).toBe(true);
  expect(container.textContent).toContain(NO_CAPTION_TRACK);
});

it("tells a new project with no cut to add captions when captions are chosen", async () => {
  const timeline = { ...data.timeline!, tracks: data.timeline!.tracks.filter(t => t.kind !== "caption") };
  await act(async () => useProjectStore.setState({ current: { ...data, timeline } }));
  await show(<ExportSheet hasCut={false} onClose={() => {}} />);
  expect(container.textContent).toContain("There’s no video to export yet.");
  await click(buttonByText("Captions")!);
  expect(exportButton()!.disabled).toBe(true);
  expect(container.textContent).toContain(NO_CAPTION_TRACK);
  expect(container.textContent).not.toContain("There’s no video to export yet.");
});

it("disables caption export when the range has no cues", async () => {
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(buttonByText("Captions")!);
  await click(buttonByText("Custom")!);
  await act(() => {
    const set = (id: string, value: string) => {
      const field = container.querySelector<HTMLInputElement>(id)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    set("#export-start", "0:12.000");
    set("#export-end", "0:15.000");
  });
  expect(exportButton()!.disabled).toBe(true);
  expect(container.textContent).toContain(NO_CAPTIONS_IN_RANGE);
});

it("does not throw when the chosen caption track is removed while Export is open", async () => {
  const extra = { id: "c2", kind: "caption" as const, name: "Titles", muted: false, hidden: false, clips: [
    { id: "t1", kind: "caption" as const, timelineIn: 0.5, timelineOut: 1.5, text: "Title", enabled: true },
  ] };
  const timeline = { ...data.timeline!, tracks: [...data.timeline!.tracks, extra] };
  await act(async () => useProjectStore.setState({ current: { ...data, timeline } }));
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(buttonByText("Captions")!);
  await selectOption(container.querySelector<HTMLButtonElement>("#export-track")!, "Titles");
  const withoutTitles = { ...data.timeline!, tracks: data.timeline!.tracks };
  await act(async () => useProjectStore.setState({ current: { ...data, timeline: withoutTitles } }));
  expect(container.querySelector("#export-track")).toBeNull();
  expect(exportButton()!.disabled).toBe(false);
});

it("waits for the timeline of a new head before it exports captions", async () => {
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(buttonByText("Captions")!);
  expect(exportButton()!.disabled).toBe(false);
  // An edit lands while the sheet is open: the head moves before its timeline is loaded.
  expect(container.textContent).not.toContain(LOADING_LATEST_EDIT);
  await act(async () => useProjectStore.setState({ current: { ...data, project: { ...data.project, head: "v-next" } } }));
  expect(exportButton()!.disabled).toBe(true);
  expect(container.textContent).toContain(LOADING_LATEST_EDIT);
  await act(async () => useProjectStore.setState({ current: {
    ...data, project: { ...data.project, head: "v-next" }, timeline: { ...data.timeline!, version: "v-next" },
  } }));
  expect(exportButton()!.disabled).toBe(false);
  expect(container.textContent).not.toContain(LOADING_LATEST_EDIT);
});

it("offers a caption track picker only when more than one caption track is visible", async () => {
  const extra = { id: "c2", kind: "caption" as const, name: "Titles", muted: false, hidden: false, clips: [] };
  const timeline = { ...data.timeline!, tracks: [...data.timeline!.tracks, extra] };
  const choose = vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 22, path: "/chosen/Interview.vtt" });
  const save = vi.spyOn(desktop, "finishVideoExport").mockResolvedValue("/chosen/Interview.vtt");
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  await act(async () => useProjectStore.setState({ current: { ...data, timeline } }));
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(buttonByText("Captions")!);
  await click(buttonByText("WebVTT (.vtt)")!);
  expect(container.querySelector("#export-track")!.textContent).toBe("Captions");
  await selectOption(container.querySelector<HTMLButtonElement>("#export-track")!, "Titles");
  expect(exportButton()!.disabled).toBe(true);
  expect(container.textContent).toContain(NO_CAPTIONS_IN_RANGE);
  await selectOption(container.querySelector<HTMLButtonElement>("#export-track")!, "Captions");
  await click(exportButton()!);
  expect(choose).toHaveBeenCalledWith(`${data.project.name}.vtt`);
  expect(save).toHaveBeenCalledWith(22, api.vttUrl(PRJ, data.project.head!, { trackId: "c1" }));
});

it("says an export is waiting to start or finishing, with no percent that would sit still", async () => {
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 9, path: "/chosen/cut.mp4" });
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  let state: Render = { ...data.renders[0]!, id: "behind-others", version: data.project.head!, kind: "full", quality: "delivery", range: null, state: "queued", progress: 0 };
  vi.spyOn(api, "requestRender").mockImplementation(async () => ({ render: state }));
  vi.spyOn(api, "render").mockImplementation(async () => ({ render: state }));
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(exportButton()!);
  const bar = () => container.querySelector<HTMLProgressElement>("progress.activity-progress")!;
  const line = () => container.querySelector(".activity-progress + [role='status']")?.textContent;
  const reads = (text: string) => act(async () => { await vi.waitFor(() => expect(line()).toBe(text), { timeout: 2500 }); });
  // Behind other renders there is nothing to count: no "0%", and a bar with no value.
  expect(line()).toBe("Waiting to start");
  expect(bar().hasAttribute("value")).toBe(false);
  state = { ...state, state: "running", progress: 0.42 };
  await reads("Exporting · 42%");
  expect(bar().position).toBe(0.42);
  // The engine counts the picture, which ends at 97%. The audio mix and the final join report nothing.
  state = { ...state, progress: 0.97 };
  await reads("Finishing…");
  expect(bar().hasAttribute("value")).toBe(false);
  await click(button("Cancel export")!);
});

it("shows the part of an export an earlier one already encoded as reused, not as progress made", async () => {
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 9, path: "/chosen/cut.mp4" });
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  let state: Render = { ...data.renders[0]!, id: "head-start", version: data.project.head!, kind: "full", quality: "delivery", range: null,
    state: "running", progress: 0.44, reused: { seconds: 198, progress: 0.44 } };
  vi.spyOn(api, "requestRender").mockImplementation(async () => ({ render: state }));
  vi.spyOn(api, "render").mockImplementation(async () => ({ render: state }));
  await show(<ExportSheet hasCut onClose={() => {}} />);
  await click(exportButton()!);
  const striped = () => container.querySelector<HTMLElement>(".activity-progress-reused");
  const key = () => container.querySelector("[data-testid='export-reused']")?.textContent;
  await act(async () => { await vi.waitFor(() => expect(key()).toBe("Reused from an earlier export · 3:18Exporting now"), { timeout: 2500 }); });
  expect(container.textContent).toContain("Exporting · 44%");
  expect(striped()!.style.width).toBe("44%");
  expect(striped()!.getAttribute("aria-hidden")).toBe("true");
  // New work fills on past the reused part, which keeps its width.
  state = { ...state, progress: 0.6 };
  await act(async () => { await vi.waitFor(() => expect(container.textContent).toContain("Exporting · 60%"), { timeout: 2500 }); });
  expect(striped()!.style.width).toBe("44%");
  // Once the percent stops, so does the split.
  state = { ...state, progress: 0.97 };
  await act(async () => { await vi.waitFor(() => expect(container.textContent).toContain("Finishing…"), { timeout: 2500 }); });
  expect(striped()).toBeNull();
  expect(key()).toBeUndefined();
  await click(button("Cancel export")!);
});

it("maps a visible cut minute onto only the needed trimmed source chunks", () => {
  const source = data.media.find(m => m.transcriptId)!;
  const base = mediaClipsFor(data.timeline!)[0]!.clip;
  const clip = { ...base, mediaId: source.id, timelineIn: 60, sourceIn: 180, sourceOut: 420, speed: 2 };
  const clips = [{ trackId: "video", clip }, { trackId: "audio", clip }, { trackId: "video", clip: { ...clip, timelineIn: 480 } }];
  expect(transcriptChunks(undefined, [source], clips, 60, 120).map(c => [c.mediaId, c.from, c.to]))
    .toEqual([[source.id, 180, 240], [source.id, 240, 300]]);
  expect(transcriptChunks(undefined, [source], clips, 240, 300)).toEqual([]);
});

it("adds a second zoom step to the one under way, and turns a zoom back from where it has got to", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
  let now = 0, id = 0;
  const pending = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { pending.set(++id, fn); return id; });
  vi.stubGlobal("cancelAnimationFrame", (token: number) => pending.delete(token));
  const advance = (ms: number) => act(() => {
    now += ms;
    const callbacks = [...pending.values()];
    pending.clear();
    callbacks.forEach(fn => fn(now));
  });
  const seek = vi.fn();
  const render = (time: number) => show(<TimelineScrubber duration={3468} playhead={time} onSeek={seek} frameAt={() => undefined} />);
  usePlayerStore.setState({ time: 50, playing: true });
  await render(50);
  const slider = container.querySelector(".timeline-slider");
  await click(labeled("Zoom in"));
  expect(zoomPct()).toBe("100%");
  await advance(130);
  const halfway = parseFloat(zoomPct());
  expect(halfway).toBeGreaterThan(100);
  expect(halfway).toBeLessThan(200);
  await render(51); // An unrelated playback tick must not pull the view back.
  expect(container.querySelector(".timeline-slider")).toBe(slider);
  await click(labeled("Zoom in")); // A second step compounds the pending destination.
  await advance(500);
  expect(zoomPct()).toBe("400%");
  await click(labeled("Zoom out"));
  await advance(60);
  await fitBySlider(); // Reverse an in-flight zoom from its current pose.
  await advance(500);
  expect(zoomPct()).toBe("100%");
  expect(seek).not.toHaveBeenCalled();
});

it("keeps the current stream and its buffered sections on an unprepared jump between cuts of the same video", async () => {
  const timeline = data.timeline!;
  const session = { seek: vi.fn(), finishSeek: vi.fn(), dispose: vi.fn(), sourceTime: () => 0, bufferThrough: vi.fn(async () => {}) };
  const open = vi.spyOn(cutStream, "openCutStream").mockReturnValue(session);
  const draw = (at: number, version = "edited", afterWindow?: { url: string; start: number; end: number }) => show(<MemoryRouter><CutPreview
    simple={{ marks: [], cutPlayback: { key: String(at), start: at - 2, side: "after", afterWindow } }}
    workingCache={{ cache: { state: "ready", url: "/before.mp4" }, startCache: () => {} }}
    joined={{ version, timeline: { ...timeline, version }, clock: joinClock([{ start: at, end: at + 1 }], timelineDuration(timeline)) }}
    active hasCut spot={0} autoPlaySource={false} onRetryDraft={() => {}} onMedia={() => {}} /></MemoryRouter>);
  await draw(3);
  const current = player.element();
  await act(() => player.prepare());
  expect(open).toHaveBeenCalledOnce();
  await draw(8);
  expect(player.element() === current).toBe(true);
  expect(session.dispose).not.toHaveBeenCalled();
  expect(player.mediaTime(6)).toBe(6);
  await act(() => player.seek(9.5));
  expect(session.seek).toHaveBeenLastCalledWith(8.5);
  await draw(5, "edited", { url: "/short.mp4", start: 2, end: 10 });
  expect(player.element()?.getAttribute("src")).toBe("/short.mp4");
  expect(session.dispose).toHaveBeenCalledOnce();
  await draw(3, "new");
  expect(player.element()?.getAttribute("src")).not.toBe("/short.mp4");
});

it("keeps the working file open across a caption, a cut and back, changing only the playback clock", async () => {
  const timeline = data.timeline!;
  const cut = { start: 4, end: 5 };
  const clock = joinClock([cut], timelineDuration(timeline));
  const file = "/working.mp4";
  const after = { timeline, version: timeline.version, file, clock, start: 2, end: 7 };
  const before = { timeline: { ...timeline, version: "original" }, version: "original", file: "/before.mp4", start: 2 };
  const plan = { key: "cut", cut, before, after };
  const draw = (side?: "before" | "after", available = true) => show(<MemoryRouter><CutPreview
    simple={{ marks: [], cutPlayback: side ? { key: plan.key, start: 2, side, beforeFile: before.file, afterFile: file } : undefined,
      nextCutPlayback: !side ? plan : undefined }}
    workingCache={{ cache: available ? { state: "ready", url: file } : undefined, startCache: () => {} }}
    hasCut active draftVersion={side && before.version} draft={side && before.timeline} joined={side === "after" ? after : undefined}
    spot={0} autoPlaySource={false} onRetryDraft={() => {}} onMedia={() => {}} /></MemoryRouter>);
  await draw();
  const video = player.element();
  expect(video?.getAttribute("src")).toBe(file);
  expect(container.querySelectorAll('.watch-monitor video[src="/working.mp4"]')).toHaveLength(1);
  await draw("after");
  expect(player.element()).toBe(video);
  expect(player.mediaTime(8)).toBe(7);
  // A background refresh of the working file must not interrupt this listen.
  await draw("after", false);
  expect(player.element()).toBe(video);
  await draw("before");
  expect(player.element()?.getAttribute("src")).toBe(before.file);
  expect(video?.closest("[data-parked]")).not.toBeNull();
  await draw("after");
  expect(player.element()).toBe(video);
  await draw();
  expect(player.element()).toBe(video);
  expect(player.mediaTime(8)).toBe(8);
});
