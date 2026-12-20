// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FullscreenIcon, fullscreenStrokes, PlayPauseIcon, playPauseStrokes, SoundIcon, soundStrokes } from "./MovingIcon";
import { CopyLabel, Segmented } from "./primitives";

let root: Root;
let container: HTMLDivElement;
let frames: FrameRequestCallback[];
let reduced: boolean;
const show = (what: ReactElement) => act(async () => root.render(what));
const tick = (now: number) => { for (const frame of frames.splice(0)) frame(now); };
const drawn = () => [...container.querySelectorAll("g:first-child path")].map(path => path.getAttribute("d"));
const resting = () => container.querySelector<SVGGElement>("g:first-child")!.style.display !== "none";
const moving = () => container.querySelectorAll("g:last-child path").length;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  frames = [];
  reduced = false;
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
  vi.stubGlobal("cancelAnimationFrame", () => { frames = []; });
  vi.spyOn(window, "matchMedia").mockImplementation(() => ({ matches: reduced }) as MediaQueryList);
  Element.prototype.animate ??= (() => ({ cancel() {} })) as never;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("moves an icon between its two states and rests on the plain one", async () => {
  await show(<PlayPauseIcon playing={false} />);
  const play = drawn();
  expect([resting(), moving(), frames.length]).toEqual([true, 0, 0]);

  await show(<PlayPauseIcon playing />);
  expect(drawn()).not.toEqual(play);
  tick(1000);
  tick(1100);
  expect([resting(), moving()]).toEqual([false, 2]);
  tick(1200);
  expect([resting(), moving(), frames.length]).toEqual([true, 0, 0]);
});

it("turns back from where it is when pressed again halfway, and leaves nothing running once gone", async () => {
  await show(<SoundIcon muted={false} />);
  await show(<SoundIcon muted />);
  tick(0);
  tick(60);
  const halfway = container.querySelector("g:last-child")!.innerHTML;
  await show(<SoundIcon muted={false} />);
  expect(container.querySelector("g:last-child")!.innerHTML).toBe(halfway);
  tick(100);
  tick(400);
  expect([resting(), moving()]).toEqual([true, 0]);
  await show(<SoundIcon muted />);
  await show(<></>);
  expect(frames).toEqual([]);
});

it("changes at once with motion reduced", async () => {
  reduced = true;
  await show(<FullscreenIcon expanded={false} />);
  await show(<FullscreenIcon expanded />);
  expect([resting(), moving(), frames.length]).toEqual([true, 0, 0]);
  expect(drawn()).toEqual(["M6 2v4H2m8-4v4h4M2 10h4v4m4 0v-4h4"]);
});

it("starts and ends each path on the icon it leaves and the one it becomes", () => {
  expect(playPauseStrokes(1).map(({ d, width }) => [d, width])).toEqual([["M4 3L4 3L4 13L4 13z", 2.4], ["M12 3L12 3L12 13L12 13z", 2.4]]);
  expect(playPauseStrokes(0).map(stroke => stroke.width)).toEqual([0, 0]);
  expect(fullscreenStrokes(0)[0]!.d).toBe("M6 2L2 2L2 6M10 2L14 2L14 6M2 10L2 14L6 14M10 14L14 14L14 10");
  expect(fullscreenStrokes(1)[0]!.d).toBe("M6 2L6 6L2 6M10 2L10 6L14 6M2 10L6 10L6 14M10 14L10 10L14 10");
  for (let k = 0; k <= 1; k += .05) {
    const [, wave, , cross] = soundStrokes(k);
    expect(Math.min(wave!.part!, cross!.part!)).toBe(0);
  }
});

it("slides the highlight from the last choice to the new one, and only then", async () => {
  const slides: Array<{ onfinish?: () => void; cancel: () => void }> = [];
  const animate = vi.spyOn(Element.prototype, "animate").mockImplementation(() => {
    const slide = { cancel: vi.fn() };
    slides.push(slide);
    return slide as never;
  });
  const options = [{ value: "a", label: "A" }, { value: "b", label: "B" }];
  const choices = (value?: string) => <Segmented label="Choice" options={options} value={value} onChange={() => {}} />;
  const group = () => container.querySelector<HTMLElement>('[role="group"]')!;
  await show(choices());
  await show(choices("a"));
  expect(animate).not.toHaveBeenCalled();
  await show(choices("b"));
  expect([animate.mock.calls.length, "sliding" in group().dataset]).toEqual([1, true]);
  await act(async () => slides[0]!.onfinish!());
  expect("sliding" in group().dataset).toBe(false);
  reduced = true;
  await show(choices("a"));
  expect([animate.mock.calls.length, "sliding" in group().dataset]).toEqual([1, false]);
});

it("reads out only the word a copy button shows", async () => {
  const read = () => [...container.querySelectorAll('.copy-label > span:not([aria-hidden])')].map(word => word.textContent);
  await show(<CopyLabel copied={false}>Copy chapters</CopyLabel>);
  expect(read()).toEqual(["Copy chapters"]);
  await show(<CopyLabel copied>Copy chapters</CopyLabel>);
  expect(read()).toEqual(["Copied"]);
});
