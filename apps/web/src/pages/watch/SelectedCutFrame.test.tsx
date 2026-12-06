// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { player } from "../../lib/player";
import { isPreparedPreview } from "../../lib/fastFileStream";
import { SelectedCutFrame } from "./SelectedCutFrame";

vi.mock("../../lib/fastFileStream", () => ({ isPreparedPreview: vi.fn(() => false) }));

vi.mock("../../lib/player", () => ({
  player: { element: vi.fn(), elementTime: (time: number) => time, scrubPresentation: vi.fn(), stillReady: vi.fn() },
}));

const fps = 30000 / 1001;
const target = 11.99;
// The presentation timestamp can be fractionally below the nominal frame start.
const correct = Math.floor(target * fps) / fps - 0.000001;
let video: HTMLVideoElement, container: HTMLDivElement, root: Root;
let callback: VideoFrameRequestCallback | undefined;
const still = () => container.querySelector("img");
const show = (time = target) => act(() => root.render(<SelectedCutFrame time={time} fps={fps} url={`/still-${time}.jpg`} />));
const present = (mediaTime: number) => act(() => {
  const draw = callback!;
  callback = undefined;
  draw(0, { mediaTime } as VideoFrameCallbackMetadata);
});
const wait = () => act(() => { vi.advanceTimersByTime(120); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  container = document.createElement("div");
  root = createRoot(container);
  video = document.createElement("video");
  video.currentTime = target;
  vi.spyOn(video, "readyState", "get").mockReturnValue(4);
  video.requestVideoFrameCallback = cb => { callback = cb; return 1; };
  video.cancelVideoFrameCallback = () => { callback = undefined; };
  vi.mocked(player.element).mockReturnValue(video);
  vi.mocked(player.scrubPresentation).mockReturnValue(null);
});

afterEach(() => {
  act(() => root.unmount());
  expect(callback).toBeUndefined();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("holds the exact still when a fast drag reports the right clock but presents the preceding picture", () => {
  vi.mocked(player.scrubPresentation).mockReturnValue(11.17);
  show();
  expect(still()).toBeNull();
  wait();
  expect(still()).toBeTruthy();
  act(() => { video.dispatchEvent(new Event("seeked")); });
  present(11.19);
  expect(still()).toBeTruthy();
  present(correct);
  expect(still()).toBeNull();
  expect(callback).toBeUndefined();
  expect(player.scrubPresentation).toHaveBeenCalledTimes(1);
});

it("avoids another still when the requested frame was already shown", () => {
  vi.mocked(player.scrubPresentation).mockReturnValue(correct);
  show();
  wait();
  expect(still()).toBeNull();
  expect(callback).toBeUndefined();
});

it("waits for a queued seek even if the previous picture happens to match", () => {
  video.currentTime = 4;
  vi.mocked(player.scrubPresentation).mockReturnValue(correct);
  show();
  wait();
  expect(still()).toBeTruthy();
  present(4);
  video.currentTime = target;
  act(() => { video.dispatchEvent(new Event("seeked")); });
  expect(still()).toBeTruthy();
  present(correct);
  expect(still()).toBeNull();
});

it("remembers a matching presentation that arrived before seeked", () => {
  const seeking = vi.spyOn(video, "seeking", "get").mockReturnValue(true);
  show();
  wait();
  present(correct);
  expect(still()).toBeTruthy();
  seeking.mockReturnValue(false);
  act(() => { video.dispatchEvent(new Event("seeked")); });
  expect(still()).toBeNull();
  expect(callback).toBeUndefined();
});

it("ignores a late presentation from a previous selection and lets advancing playback take over", () => {
  show();
  const stale = callback!;
  video.currentTime = 18;
  show(18);
  wait();
  act(() => stale(0, { mediaTime: correct } as VideoFrameCallbackMetadata));
  expect(still()?.getAttribute("src")).toBe("/still-18.jpg");
  vi.spyOn(video, "paused", "get").mockReturnValue(false);
  video.currentTime = 18.1;
  present(18.1);
  expect(still()).toBeNull();
  expect(callback).toBeUndefined();
});

it("gives a prepared file time to land without rendering a separate still for each click", () => {
  vi.mocked(isPreparedPreview).mockReturnValueOnce(true);
  Object.defineProperty(video, "currentSrc", { value: "blob:prepared" });
  show();
  expect(still()).toBeNull();
  wait();
  expect(still()).toBeTruthy();
  present(correct);
  expect(still()).toBeNull();
});

it("still requests an unbuffered stream frame immediately and removes it on seeked", () => {
  vi.mocked(player.scrubPresentation).mockReturnValue(undefined);
  Object.defineProperty(video, "currentSrc", { value: "blob:stream" });
  video.currentTime = 0;
  show();
  expect(still()).toBeTruthy();
  video.currentTime = target;
  act(() => { video.dispatchEvent(new Event("seeked")); });
  expect(still()).toBeNull();
  expect(callback).toBeUndefined();
});
