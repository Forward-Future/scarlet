// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  MONITOR_LOAD_GRACE_MS,
  MONITOR_LOAD_HINT_MS,
  MONITOR_LOAD_LEAVE_MS,
  MonitorLoadOverlay,
  type LeadInFrames,
} from "./MonitorLoadOverlay";
import { holdBeforeRelease } from "./useMonitorPicture";
import { usePlayerStore } from "../../stores/player";
import { resetShortcutsStore, useShortcutsStore } from "../../stores/shortcuts";

let root: Root;
let container: HTMLDivElement;

interface HarnessProps {
  openingJoin?: boolean;
  applyingEdits?: boolean;
  disabled?: boolean;
  canWatchBefore?: boolean;
  transitionKey?: string;
  leadIn?: LeadInFrames | (() => LeadInFrames);
  initialPicture?: string;
  videoWaiting?: boolean;
  waitStage?: string;
  waitProgress?: string;
  waitFraction?: string;
  showVideo?: boolean;
  file?: string;
}

function Harness({
  openingJoin = false,
  applyingEdits = false,
  disabled = false,
  canWatchBefore = false,
  transitionKey = "cut-1:after",
  leadIn = { fast: "/frames/fast.jpg", sharp: "/frames/sharp.jpg" },
  initialPicture,
  videoWaiting = false,
  waitStage,
  waitProgress,
  waitFraction,
  showVideo = true,
  file,
}: HarnessProps) {
  const monitor = useRef<HTMLDivElement>(null);
  return (
    <div ref={monitor} className="watch-monitor">
      {showVideo && (
        <video
          id="active" key={file} src={file}
          data-waiting={videoWaiting || undefined}
          data-wait-stage={waitStage}
          data-wait-progress={waitProgress}
          data-wait-fraction={waitFraction}
        />
      )}
      <MonitorLoadOverlay
        monitor={monitor}
        openingJoin={openingJoin}
        applyingEdits={applyingEdits}
        disabled={disabled}
        transitionKey={transitionKey}
        initialPicture={initialPicture}
        resolveLeadIn={typeof leadIn === "function" ? leadIn : () => leadIn}
        canWatchBefore={canWatchBefore}
      />
    </div>
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetShortcutsStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const render = (props: HarnessProps = {}) => act(async () => root.render(<Harness {...props} />));
const after = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
const overlay = () => container.querySelector<HTMLElement>(".monitor-load");
const card = () => container.querySelector<HTMLElement>(".monitor-load-card");
const hint = () => container.querySelector<HTMLElement>(".monitor-load-hint");
const still = () => container.querySelector<HTMLImageElement>(".monitor-load-still");
const barFill = () => container.querySelector<HTMLElement>(".monitor-load-fill");

it("stays silent inside the 180ms grace period, then shows one unified progress card with no duplicate spinners or bottom hairline", async () => {
  await render({ openingJoin: true, showVideo: false, canWatchBefore: true });
  await after(MONITOR_LOAD_GRACE_MS - 1);
  expect(overlay()).toBeNull();

  // At 180ms: dimmed lead-in still + single centered progress card appear together (no separate ring or edge bar).
  await after(1);
  expect(overlay()?.dataset.active).toBe("true");
  expect(overlay()?.dataset.stage).toBe("preparing");
  expect(still()?.getAttribute("src")).toBe("/frames/fast.jpg");
  expect(container.querySelector(".monitor-load-ring")).toBeNull();
  expect(container.querySelector(".monitor-load-bar")).toBeNull();
  expect(card()?.getAttribute("role")).toBe("status");
  expect(card()?.textContent).toContain("Preparing this edit");
  expect(barFill()?.classList.contains("is-indeterminate")).toBe(true);
  expect(hint()).toBeNull();

  // At 2.5s total on After of a review cut: quiet Before shortcut hint appears beneath the card.
  await after(MONITOR_LOAD_HINT_MS - MONITOR_LOAD_GRACE_MS - 1);
  expect(hint()).toBeNull();
  await after(1);
  expect(hint()?.textContent).toContain("Press \\ to watch Before while After renders");

  // When ready: status role clears immediately, the bar finishes cleanly to 100%, and the curtain lifts over 280ms.
  await render({ openingJoin: false, showVideo: true, canWatchBefore: true });
  expect(overlay()?.dataset.leaving).toBe("true");
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(barFill()?.classList.contains("is-complete")).toBe(true);
  expect(barFill()?.style.width).toBe("100%");
  await after(MONITOR_LOAD_LEAVE_MS);
  expect(overlay()).toBeNull();
});

it("bridges openingJoin into CutStream rendering and shows live percentage and multi-section progress", async () => {
  await render({ openingJoin: true, showVideo: false, canWatchBefore: false });
  await after(500);
  expect(overlay()?.dataset.stage).toBe("preparing");
  expect(card()?.textContent).toContain("Preparing this edit");

  // Single-cut draft arrives and CutStream mounts with preroll section 0/2 still starting (no encoder tick yet).
  await render({ openingJoin: false, showVideo: true, videoWaiting: true, waitStage: "rendering", waitProgress: "0/2" });
  expect(overlay()?.dataset.active).toBe("true");
  expect(overlay()?.dataset.stage).toBe("rendering");
  expect(card()?.querySelector(".monitor-load-label")?.textContent).toBe("Rendering");
  expect(card()?.querySelector(".monitor-load-meta")?.textContent).toBe("1 of 2");
  expect(barFill()?.classList.contains("is-indeterminate")).toBe(true);

  // Live encoder fraction arrives -> bar switches cleanly to determinate width with live percentage.
  await render({ openingJoin: false, showVideo: true, videoWaiting: true, waitStage: "rendering", waitProgress: "0/2", waitFraction: "0.36" });
  expect(card()?.querySelector(".monitor-load-meta")?.textContent).toBe("1 of 2 · 36%");
  expect(barFill()?.classList.contains("is-indeterminate")).toBe(false);
  expect(barFill()?.style.width).toBe("36%");

  // First section lands and second progresses -> advances smoothly without going backwards.
  await render({ openingJoin: false, showVideo: true, videoWaiting: true, waitStage: "rendering", waitProgress: "1/2", waitFraction: "0.74" });
  expect(card()?.querySelector(".monitor-load-meta")?.textContent).toBe("2 of 2 · 74%");
  expect(barFill()?.style.width).toBe("74%");

  // Not a review cut After side -> no Before hint even past 2.5s.
  await after(2500);
  expect(hint()).toBeNull();

  // Preroll completes -> completes to 100% and lifts cleanly.
  await render({ openingJoin: false, showVideo: true, videoWaiting: false });
  expect(overlay()?.dataset.leaving).toBe("true");
  expect(card()?.querySelector(".monitor-load-meta")?.textContent).toBe("2 of 2 · 100%");
  expect(barFill()?.style.width).toBe("100%");
  await after(MONITOR_LOAD_LEAVE_MS);
  expect(overlay()).toBeNull();
});

it("shows Adding new edits with live progress when applying paused edits to the timeline", async () => {
  await render({ applyingEdits: true, videoWaiting: true, waitStage: "rendering", waitFraction: "0.48" });
  await after(MONITOR_LOAD_GRACE_MS);
  expect(overlay()?.dataset.stage).toBe("applying");
  expect(card()?.querySelector(".monitor-load-label")?.textContent).toBe("Adding new edits");
  expect(card()?.querySelector(".monitor-load-meta")?.textContent).toBe("48%");
  expect(barFill()?.style.width).toBe("48%");

  await render({ applyingEdits: true, videoWaiting: true, waitStage: "rendering", waitFraction: "0.82" });
  expect(card()?.querySelector(".monitor-load-meta")?.textContent).toBe("82%");
  expect(barFill()?.style.width).toBe("82%");

  await render({ applyingEdits: false, videoWaiting: false });
  expect(overlay()?.dataset.leaving).toBe("true");
  expect(barFill()?.style.width).toBe("100%");
  await after(MONITOR_LOAD_LEAVE_MS);
  expect(overlay()).toBeNull();
});

it("upgrades the lead-in still from fast scrub frame to sharp composite frame", async () => {
  const preloads: HTMLImageElement[] = [];
  const NativeImage = window.Image;
  vi.stubGlobal("Image", class extends NativeImage {
    constructor() {
      super();
      preloads.push(this);
    }
  });

  await render({ openingJoin: true, showVideo: false });
  await after(MONITOR_LOAD_GRACE_MS);
  expect(still()?.getAttribute("src")).toBe("/frames/fast.jpg");

  // Fast frame loads -> marks loaded immediately.
  await act(async () => { still()!.dispatchEvent(new Event("load")); });
  expect(still()?.dataset.loaded).toBe("true");

  // Sharp composite frame finishes preloading -> swaps in seamlessly.
  const sharpLoader = preloads.find(img => img.src.includes("/frames/sharp.jpg"));
  expect(sharpLoader).toBeDefined();
  await act(async () => { sharpLoader!.onload?.(new Event("load")); });
  expect(still()?.getAttribute("src")).toBe("/frames/sharp.jpg");
});

it("keeps holding the outgoing frame when the sharp still loads inside the first 180ms, until the still shows", async () => {
  const preloads: HTMLImageElement[] = [];
  const NativeImage = window.Image;
  vi.stubGlobal("Image", class extends NativeImage {
    constructor() {
      super();
      preloads.push(this);
    }
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  await render({ openingJoin: false, showVideo: true, transitionKey: "cut-1:after" });
  const video = container.querySelector<HTMLVideoElement>("#active")!;
  Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(video, "videoWidth", { configurable: true, value: 1920 });
  Object.defineProperty(video, "videoHeight", { configurable: true, value: 1080 });
  await act(async () => { video.dispatchEvent(new Event("pause")); });

  await render({ openingJoin: true, showVideo: false, transitionKey: "cut-2:after" });
  // A cached sharp still is ready at once, before the lead-in may show: the held frame stays on screen meanwhile.
  await act(async () => { preloads.find(img => img.src.includes("/frames/sharp.jpg"))!.onload?.(new Event("load")); });
  expect(container.querySelector(".monitor-load-held canvas")).not.toBeNull();
  expect(still()).toBeNull();
  // Past 180ms the still shows, and only then lets the held frame go.
  await after(MONITOR_LOAD_GRACE_MS);
  expect(still()?.getAttribute("src")).toBe("/frames/sharp.jpg");
  expect(container.querySelector(".monitor-load-held")).toBeNull();
});

it("dismisses immediately on errors or when reduced motion is enabled", async () => {
  const query = window.matchMedia("(prefers-reduced-motion: reduce)");
  let reduced = false;
  vi.spyOn(window, "matchMedia").mockReturnValue(Object.create(query, { matches: { get: () => reduced } }));

  // Error (`disabled`) clears immediately without leaving fade.
  await render({ openingJoin: true, showVideo: false });
  await after(MONITOR_LOAD_GRACE_MS);
  expect(card()).not.toBeNull();
  await render({ openingJoin: true, showVideo: false, disabled: true });
  expect(overlay()).toBeNull();

  // Reduced motion clears immediately on ready without 280ms leave fade.
  reduced = true;
  await render({ openingJoin: true, showVideo: false, disabled: false });
  await after(MONITOR_LOAD_GRACE_MS);
  expect(overlay()).not.toBeNull();
  await render({ openingJoin: false, showVideo: true, disabled: false });
  expect(overlay()).toBeNull();
});

it("captures and holds the outgoing video frame across openingJoin until the lead-in still loads", async () => {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);

  await render({ openingJoin: false, showVideo: true, transitionKey: "cut-1:after" });
  const video = container.querySelector<HTMLVideoElement>("#active")!;
  Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(video, "videoWidth", { configurable: true, value: 1920 });
  Object.defineProperty(video, "videoHeight", { configurable: true, value: 1080 });

  // Pausing before switching cuts captures the outgoing frame.
  await act(async () => { video.dispatchEvent(new Event("pause")); });
  expect(drawImage).toHaveBeenCalledTimes(1);

  // Even inside the first 180ms of `openingJoin`, the outgoing frame holds softly instead of snapping black.
  await render({ openingJoin: true, showVideo: false, transitionKey: "cut-2:after" });
  const heldCanvas = container.querySelector<HTMLCanvasElement>(".monitor-load-held canvas");
  expect(heldCanvas).not.toBeNull();
  expect(container.querySelector(".monitor-load-scrim")).toBeNull();
  expect(barFill()).toBeNull();

  // Once past 180ms and the lead-in still loads, the lead-in replaces the held frame.
  await after(MONITOR_LOAD_GRACE_MS);
  expect(container.querySelector(".monitor-load-held")?.hasAttribute("data-dimmed")).toBe(true);
  await act(async () => { still()!.dispatchEvent(new Event("load")); });
  expect(container.querySelector(".monitor-load-held")).toBeNull();
});

it("drops the previous cut's sharp preview on a switch and the last one when leaving the editor", async () => {
  const calls: AbortSignal[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>((_, init) => {
    calls.push(init!.signal!);
    return new Promise(() => {});
  }));
  const show = (key: string) => render({ openingJoin: true, transitionKey: key,
    leadIn: { fast: "/frames/fast.jpg", sharp: `/projects/p/versions/${key}/frame?frame=37` } });
  await show("first");
  await after(MONITOR_LOAD_GRACE_MS);
  expect(still()?.getAttribute("src")).toBe("/frames/fast.jpg");
  await show("next");
  expect(calls.map(c => c.aborted)).toEqual([true, false]);
  await act(async () => root.render(null));
  expect(calls[1]!.aborted).toBe(true);
});

async function outgoingPicture() {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  await render({ file: "/old.mp4" });
  const video = container.querySelector("video")!;
  Object.defineProperties(video, { readyState: { value: 4 }, videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
  await act(async () => { video.dispatchEvent(new Event("loadeddata")); video.dispatchEvent(new Event("pause")); });
}

it("keeps the last picture through a fast cut handoff while the stream is still waiting", async () => {
  await outgoingPicture();
  await render({ openingJoin: true, showVideo: false, transitionKey: "next" });
  await after(40);
  await render({ videoWaiting: true, transitionKey: "next" });
  expect(container.querySelector(".monitor-load-held canvas")).not.toBeNull();
  await after(179);
  expect(container.querySelector(".monitor-load-held canvas")).not.toBeNull();
  expect(card()).toBeNull();
  await after(1);
  expect(card()).not.toBeNull();
});

it("bridges cached file switches without waiting for the loading card or a change in selection", async () => {
  await outgoingPicture();
  await render({ file: "/cached.mp4" });
  const incoming = container.querySelector("video")!;
  expect(container.querySelector(".monitor-load-held canvas")).not.toBeNull();
  expect(card()).toBeNull();
  await act(async () => { incoming.dispatchEvent(new Event("loadstart")); });
  await after(180);
  expect(card()).not.toBeNull();
  Object.defineProperties(incoming, { readyState: { value: 4 }, videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
  await act(async () => { incoming.dispatchEvent(new Event("loadeddata")); });
  expect(container.querySelector(".monitor-load-held")).toBeNull();
  expect(overlay()?.dataset.leaving).toBe("true");
});

it("captures a playing stream before it releases its bytes and never covers the next player's Retry", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  await render({ file: "/stream" });
  const video = container.querySelector("video")!;
  Object.defineProperties(video, { readyState: { value: 4, configurable: true }, videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
  await act(async () => { video.dispatchEvent(new Event("playing")); });
  holdBeforeRelease(video);
  Object.defineProperty(video, "readyState", { value: 0 });
  await render({ file: "/next" });
  expect(container.querySelector(".monitor-load-held canvas")).not.toBeNull();
  await act(async () => { container.querySelector("video")!.setAttribute("data-picture-failed", "true"); });
  expect(container.querySelector(".monitor-load-held")).toBeNull();
});

it("does not carry the previous edit's rendering card or fade over the next edit", async () => {
  await outgoingPicture();
  await render({ file: "/slow.mp4", transitionKey: "slow", videoWaiting: true, waitStage: "rendering" });
  await after(MONITOR_LOAD_GRACE_MS);
  expect(card()?.textContent).toContain("Rendering");
  await render({ file: "/next.mp4", transitionKey: "next", videoWaiting: true });
  expect(card()).toBeNull();
  expect(container.querySelector(".monitor-load-held canvas")).not.toBeNull();
  await after(MONITOR_LOAD_GRACE_MS - 1);
  expect(card()).toBeNull();
  await after(1);
  expect(card()?.textContent).toContain("Loading video");
  await render({ file: "/next.mp4", transitionKey: "next" });
  expect(overlay()?.dataset.leaving).toBe("true");
  await render({ file: "/ready.mp4", transitionKey: "ready" });
  expect(card()).toBeNull();
});

it("suggests the key the editor chose for Before, and none once they cleared it", async () => {
  useShortcutsStore.getState().setBinding("compare", "B");
  await render({ openingJoin: true, showVideo: false, canWatchBefore: true });
  await after(MONITOR_LOAD_GRACE_MS);
  await after(MONITOR_LOAD_HINT_MS);
  expect(hint()?.textContent).toContain("Press B to watch Before while After renders");
  await act(async () => useShortcutsStore.getState().setBinding("compare", null));
  expect(card()).not.toBeNull();
  expect(hint()).toBeNull();
});

/** A monitor that opens on a project with nothing remembered: each still the engine is asked for is answered by hand. */
function openingMonitor() {
  const requests: { src: string; signal: AbortSignal; answer(ok?: boolean): Promise<void> }[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>((src, init) => new Promise((resolve, reject) => {
    const signal = init!.signal!;
    signal.addEventListener("abort", () => reject(signal.reason));
    requests.push({ src: String(src), signal, answer: (ok = true) => act(async () => {
      resolve(new Response(ok ? "picture" : null, { status: ok ? 200 : 500 }));
      await vi.advanceTimersByTimeAsync(0);
    }) });
  })));
  let made = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:still-${++made}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const images: HTMLImageElement[] = [];
  const NativeImage = window.Image;
  vi.stubGlobal("Image", class extends NativeImage {
    constructor() { super(); images.push(this); }
  });
  usePlayerStore.setState({ time: 12, scrubGesture: undefined });
  const show = (props: HarnessProps & { version?: string } = {}) => render({
    leadIn: () => ({ fast: "/frames/fast.jpg", sharp: `/projects/p/versions/${props.version ?? "v1"}/frame?frame=${Math.floor(usePlayerStore.getState().time * 30)}` }),
    ...props,
  });
  const decodeStills = () => act(async () => { for (const image of images) if (image.src.startsWith("blob:")) image.onload?.(new Event("load")); });
  const move = (time: number) => act(async () => usePlayerStore.setState({ time }));
  const held = () => container.querySelector<HTMLImageElement>(".monitor-load-held img")?.getAttribute("src");
  return { requests, show, decodeStills, move, held };
}

it("opens on the still at the playhead, kept through the switch to the finished file, with no card and no second request", async () => {
  const { requests, show, decodeStills, held } = openingMonitor();
  await show();
  // The finished file takes the first player's place before the still is in. That used to give the still up.
  await show({ file: "/finished.mp4" });
  expect(requests.map(r => [r.src, r.signal.aborted])).toEqual([["/projects/p/versions/v1/frame?frame=360", false]]);
  await requests[0]!.answer();
  await decodeStills();
  expect(held()).toBe("blob:still-1");
  expect(card()).toBeNull();
  // A longer wait dims that same picture under the card, never the small fast still.
  await show({ file: "/finished.mp4", openingJoin: true });
  await after(MONITOR_LOAD_GRACE_MS);
  expect(still()?.getAttribute("src")).toBe("blob:still-1");
  expect(still()?.dataset.loaded).toBe("true");
  expect(card()).not.toBeNull();
  expect(requests).toHaveLength(1);
});

it("gives the opening still up once the video can draw", async () => {
  const { requests, show, decodeStills, held } = openingMonitor();
  const drawn = () => {
    const video = container.querySelector("video")!;
    Object.defineProperties(video, { readyState: { configurable: true, value: 4 }, videoWidth: { configurable: true, value: 1920 } });
    return act(async () => { video.dispatchEvent(new Event("seeked")); });
  };
  await show();
  await requests[0]!.answer();
  await decodeStills();
  expect(held()).toBe("blob:still-1");
  await drawn();
  expect(overlay()).toBeNull();
  await act(async () => root.render(null));
  // The video can also win the race.
  await show();
  await drawn();
  expect(requests[1]!.signal.aborted).toBe(true);
  expect(overlay()).toBeNull();
});

it("never opens on a still from another moment or version", async () => {
  const { requests, show, decodeStills, move, held } = openingMonitor();
  await show();
  // The saved place is restored just after the player mounts, and an edit can land while the still is made.
  await move(700);
  await show({ version: "v2" });
  expect(requests.map(r => [r.src, r.signal.aborted])).toEqual([
    ["/projects/p/versions/v1/frame?frame=360", true],
    ["/projects/p/versions/v1/frame?frame=21000", true],
    ["/projects/p/versions/v2/frame?frame=21000", false],
  ]);
  await requests[2]!.answer();
  await decodeStills();
  expect(held()).toBe("blob:still-1");
  // The editor moves on before the video is ready. The still goes, and dragging doesn't ask for one a frame.
  await move(701);
  expect(held()).toBeUndefined();
  await move(702);
  await move(703);
  expect(requests.slice(3).filter(r => !r.signal.aborted)).toEqual([]);
  expect(requests.length).toBeLessThanOrEqual(4);
});

it("opens as before when the still fails, the monitor has a picture to hold, or there is no video to show", async () => {
  const { requests, show, decodeStills, held } = openingMonitor();
  await show();
  await requests[0]!.answer(false);
  await decodeStills();
  expect(overlay()).toBeNull();
  await act(async () => root.render(null));
  await show({ initialPicture: "/poster.jpg" });
  expect(held()).toBe("/poster.jpg");
  await act(async () => root.render(null));
  await show({ disabled: true });
  expect(overlay()).toBeNull();
  expect(requests).toHaveLength(1);
});
