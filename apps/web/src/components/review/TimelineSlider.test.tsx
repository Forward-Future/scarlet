// @vitest-environment happy-dom
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../../stores/player";
import { TimelineSlider, playheadTransforms } from "./TimelineSlider";

let root: Root, container: HTMLDivElement;
const initial = usePlayerStore.getState();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  usePlayerStore.setState(initial, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let renders = 0;
const drag = { current: null as unknown };
const draw = (props: { from?: number; span?: number; skippedRanges?: { start: number; end: number }[]; loupe?: boolean } = {}) =>
  act(async () => root.render(<Profiler id="slider" onRender={() => { renders++; }}>
    <TimelineSlider start={0} end={120} from={props.from ?? 0} span={props.span ?? 120} width={600} zoomSpace={0} drag={drag}
      skippedRanges={props.skippedRanges} loupe={props.loupe ?? false} selectPosition={() => {}} />
  </Profiler>));
const slider = () => container.querySelector<HTMLElement>('[role="slider"]')!;
const head = () => container.querySelector<HTMLElement>(".timeline-playhead");
const stamp = () => container.querySelector<HTMLElement>(".timeline-playhead-time");
const at = (el: HTMLElement | null) => parseFloat(el!.style.transform.slice("translate3d(".length));
const tick = (time: number, seek?: boolean) => act(() => usePlayerStore.getState().setTime(time, seek));

it("places the playhead and its time with transforms of timeline-wide layers, at the same share of the timeline left used", () => {
  expect(playheadTransforms(37.5, 600, 0)).toEqual({
    playhead: "translate3d(37.5%, 0, 0)",
    stamp: "translateX(min(37.5%, calc(100% - 0px)))",
    label: "translateX(-37.5%)",
  });
  // With room kept at the end, the label stops short of it and anchors by the ruler's own width, as before.
  expect(playheadTransforms(99, 600, 60)).toEqual({
    playhead: "translate3d(99%, 0, 0)",
    stamp: "translateX(min(99%, calc(100% - 60px)))",
    label: "translateX(-100%)",
  });
});

it("follows playback without drawing the slider again: two transforms, the time, and the value once a second", async () => {
  usePlayerStore.setState({ time: 30, playing: false });
  await draw();
  expect(at(head())).toBeCloseTo(25);
  expect(head()!.style.left).toBe("");
  expect(slider().getAttribute("aria-valuenow")).toBe("30");
  expect(slider().getAttribute("aria-valuetext")).toBe("0:30.000");
  // The time reads as DimMs draws it: whole seconds, then a dimmed ".123".
  const label = stamp()!.querySelector<HTMLElement>(".timeline-playhead-label")!;
  expect(label.innerHTML).toBe('0:30<span class="time-ms">.000</span>');

  act(() => usePlayerStore.setState({ playing: true }));
  expect(label.textContent).toBe("0:30");
  renders = 0;
  for (const time of [30.016, 30.033, 30.05, 30.5, 30.99]) await tick(time);
  expect(renders).toBe(0);
  expect(at(head())).toBeCloseTo(30.99 / 120 * 100);
  expect(stamp()!.style.transform).toBe(`translateX(min(${30.99 / 120 * 100}%, calc(100% - 0px)))`);
  expect(label.textContent).toBe("0:30");
  expect(head()!.classList.contains("is-gliding")).toBe(false);
  // Assistive tech isn't told sixty times a second: within a second the value holds…
  expect(slider().getAttribute("aria-valuenow")).toBe("30");
  // A tick inside a second touches only the two layers' transforms and the label's anchor.
  const records: MutationRecord[] = [];
  const seen = new MutationObserver(list => { records.push(...list); });
  seen.observe(slider(), { subtree: true, attributes: true, characterData: true, childList: true });
  await tick(30.995);
  await act(async () => { await Promise.resolve(); });
  records.push(...seen.takeRecords());
  seen.disconnect();
  const kinds = records.map(r => r.type === "attributes" ? `${(r.target as HTMLElement).className}:${r.attributeName}` : r.type);
  expect(kinds.sort()).toEqual(["timeline-playhead-label:style", "timeline-playhead-time:style", "timeline-playhead:style"]);
  // …and the value moves on with the clock's next second.
  await tick(31.007);
  expect(slider().getAttribute("aria-valuenow")).toBe("31.007");
  expect(slider().getAttribute("aria-valuetext")).toBe("0:31");
  await tick(31.4);
  expect(slider().getAttribute("aria-valuenow")).toBe("31.007");
  // A pause writes the exact value at once, with no move of the playhead.
  act(() => usePlayerStore.getState().setPlaying(false));
  expect(slider().getAttribute("aria-valuenow")).toBe("31.4");
  expect(label.textContent).toBe("0:31.400");
  // And a seek during playback does too.
  act(() => usePlayerStore.setState({ playing: true }));
  await tick(31.6, true);
  expect(slider().getAttribute("aria-valuenow")).toBe("31.6");
  expect(label.textContent).toBe("0:31");
  act(() => usePlayerStore.getState().setPlaying(false));
  expect(label.textContent).toBe("0:31.600");
  expect(renders).toBe(0);
});

it("glides on a seek, follows playback with no glide once there, and the glide's class is on the playhead and its time", async () => {
  vi.useFakeTimers();
  usePlayerStore.setState({ time: 10, playing: false });
  await draw();
  const gliding = () => [head()!, stamp()!].map(el => el.classList.contains("is-gliding"));
  expect(gliding()).toEqual([false, false]);
  await tick(70, true);
  expect(gliding()).toEqual([true, true]);
  expect(at(head())).toBeCloseTo(70 / 120 * 100);
  vi.advanceTimersByTime(300);
  act(() => usePlayerStore.setState({ playing: true }));
  await tick(70.016);
  expect(gliding()).toEqual([false, false]);
});

it("jumps at once across footage the player skips, and a glide in flight lands with the first frame after the join", async () => {
  vi.useFakeTimers();
  usePlayerStore.setState({ time: 10, playing: false });
  await draw({ skippedRanges: [{ start: 20, end: 20.2 }, { start: 24, end: 30 }] });
  const gliding = () => head()!.classList.contains("is-gliding");
  await tick(19.98, true);
  expect(gliding()).toBe(true);
  await tick(20.21);
  expect(gliding()).toBe(false);
  await tick(23.99);
  await tick(30);
  expect(gliding()).toBe(false);
  expect(at(head())).toBeCloseTo(25);
  await tick(24);
  expect(gliding()).toBe(false);
});

it("doesn't glide a drag: a scrub follows the pointer", async () => {
  usePlayerStore.setState({ time: 10, playing: false });
  await draw();
  drag.current = {};
  try {
    await tick(60, true);
    expect(head()!.classList.contains("is-gliding")).toBe(false);
  } finally {
    drag.current = null;
  }
});

it("draws the slider again only when the playhead leaves or enters the stretch in view", async () => {
  usePlayerStore.setState({ time: 10, playing: true });
  await draw({ from: 0, span: 20 });
  renders = 0;
  await tick(19.5);
  expect(renders).toBe(0);
  expect(at(head())).toBeCloseTo(97.5);
  await tick(20.5);
  expect(renders).toBe(1);
  expect(head()).toBeNull();
  expect(stamp()).toBeNull();
  await tick(21);
  expect(renders).toBe(1);
  await tick(5, true);
  expect(renders).toBe(2);
  expect(at(head())).toBeCloseTo(25);
  expect(stamp()!.textContent).toBe("0:05");
});

it("leaves the time out while the frame-by-frame loupe shows it, and moves the playhead as before", async () => {
  usePlayerStore.setState({ time: 60, playing: false });
  await draw({ loupe: true });
  expect(stamp()).toBeNull();
  await tick(90);
  expect(at(head())).toBeCloseTo(75);
});

it("keeps the glide and the playhead's own layer on transform alone, so no move of the playhead needs layout", async () => {
  // A test has no styles, so the rules are read from the stylesheet.
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(`${import.meta.dirname}/../../workspace.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(r => r[1]!.trim() === selector)?.[2] ?? "";
  expect(rule(".timeline-playhead.is-gliding, .timeline-playhead-time.is-gliding")).toMatch(/^\s*transition: transform \.26s cubic-bezier\(\.3, \.7, \.3, 1\);\s*$/);
  for (const layer of [".timeline-playhead", ".timeline-playhead-time"]) {
    expect(rule(layer)).toMatch(/right: 100%; width: 100%;/);
    expect(rule(layer)).not.toMatch(/left|transition/);
  }
  // The playhead is its own compositing layer; nothing asks for one to be kept for `left` any more.
  expect(rule(".timeline-playhead")).toMatch(/will-change: transform;/);
  expect(css).not.toMatch(/will-change: left/);
  // The label glides with its layer (and, in the simple stage, keeps only its fade, as before).
  expect(rule(".timeline-playhead-label")).toMatch(/transition: inherit;/);
});

it("docks the workspace timeline edge-to-edge across the player column without clipping the playhead cap", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(`${import.meta.dirname}/../../workspace.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(r => r[1]!.trim() === selector)?.[2] ?? "";
  const panel = rule('.simple-stage .cut-preview:not([data-expanded="true"]) .timeline-panel');
  expect(panel).toMatch(/width:\s*auto;/);
  expect(panel).toMatch(/margin-inline:\s*calc\(-1 \* var\(--stage-pad-x,\s*28px\)\);/);
  expect(panel).toMatch(/padding:\s*6px 5px 12px;/);
  expect(panel).toMatch(/border-radius:\s*0;/);
  expect(rule('.simple-stage .cut-preview:not([data-expanded="true"]):has(.timeline-panel)')).toMatch(/padding-bottom:\s*0;/);
  expect(rule('.simple-stage .cut-preview[data-expanded="true"]')).toMatch(/padding:\s*0;/);
});
