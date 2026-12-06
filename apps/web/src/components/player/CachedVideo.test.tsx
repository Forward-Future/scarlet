// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { player } from "../../lib/player";
import { usePlayerStore } from "../../stores/player";
import { CachedVideo } from "./CachedVideo";

let root: Root;
let container: HTMLDivElement;
const initial = usePlayerStore.getState();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  usePlayerStore.setState({ time: 0, playing: false, rate: 1 });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  usePlayerStore.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = (props: Partial<ComponentProps<typeof CachedVideo>> = {}) =>
  act(async () => root.render(<CachedVideo url="/renders/r1/file" label="The video" hidden={false} active autoPlay={false} {...props} />));
const video = () => container.querySelector("video")!;
/** The file's length is known: the element reports it and says so. */
const opens = (duration: number) => act(async () => {
  Object.defineProperty(video(), "duration", { configurable: true, value: duration });
  video().dispatchEvent(new Event("loadedmetadata"));
});
const retry = () => [...container.querySelectorAll("button")].find(b => b.textContent === "Retry");

const fails = () => act(async () => { video().dispatchEvent(new Event("error")); });

it("loads a file whose read failed again by itself, where the editor was, and plays on if it was playing", async () => {
  const play = vi.spyOn(player, "play").mockImplementation(() => {});
  usePlayerStore.setState({ time: 12.5, rate: 1, playing: false });
  await show();
  await opens(60);
  const load = vi.spyOn(video(), "load").mockImplementation(() => {});
  // The dead element's clock falls back to the start, and the transport reads it.
  vi.spyOn(video(), "paused", "get").mockReturnValue(false);
  await fails();
  expect(load).toHaveBeenCalledTimes(1);
  expect(retry()).toBeUndefined();
  usePlayerStore.setState({ time: 0 });
  video().currentTime = 0;
  await opens(60);
  expect(video().currentTime).toBe(12.5);
  expect(play).toHaveBeenCalledTimes(1);
});

it("honors a newer timeline seek while a failed file reopens", async () => {
  await show();
  await opens(60);
  player.seek(12.5);
  vi.spyOn(video(), "load").mockImplementation(() => {});
  await fails();
  player.seek(48);
  player.seek(6);
  await opens(60);
  expect(video().currentTime).toBe(6);
});

it("offers Retry once a file keeps failing, and Retry loads it again", async () => {
  await show();
  const load = vi.spyOn(video(), "load").mockImplementation(() => {});
  await fails();
  await fails();
  expect([load.mock.calls.length, retry()]).toEqual([2, undefined]);
  await fails();
  expect(load).toHaveBeenCalledTimes(2);
  expect(retry()).toBeDefined();
  await act(async () => retry()!.click());
  expect(load).toHaveBeenCalledTimes(3);
  expect(retry()).toBeUndefined();
  // The count starts over: it loads by itself again before offering Retry.
  await fails();
  expect([load.mock.calls.length, retry()]).toEqual([4, undefined]);
});

it("parks a standby file again once it has loaded anew", async () => {
  await show({ parkedAt: 8 });
  await opens(60);
  const load = vi.spyOn(video(), "load").mockImplementation(() => {});
  video().currentTime = 0;
  await fails();
  expect(load).toHaveBeenCalledTimes(1);
  Object.defineProperty(video(), "readyState", { configurable: true, value: 1 });
  await opens(60);
  expect(video().currentTime).toBeGreaterThan(0);
  expect(video().currentTime).toBeLessThanOrEqual(8);
});

it("opens where the editor was, at their speed, and carries on playing only if the video was", async () => {
  const play = vi.spyOn(player, "play").mockImplementation(() => {});
  usePlayerStore.setState({ time: 12.5, rate: 1.5, playing: false });
  await show();
  await opens(60);
  expect([video().currentTime, video().playbackRate]).toEqual([12.5, 1.5]);
  expect(play).not.toHaveBeenCalled();
  // A place past the end of this file opens at its end.
  usePlayerStore.setState({ time: 90 });
  await opens(60);
  expect(video().currentTime).toBe(60);
  // Taking over from a player that was playing, it plays on.
  await act(async () => root.render(null));
  usePlayerStore.setState({ time: 3, playing: true });
  await show();
  await opens(60);
  expect(play).toHaveBeenCalledTimes(1);
  // Once, not each time the file reports its length again.
  await opens(60);
  expect(play).toHaveBeenCalledTimes(1);
});

it("stays paused when the editor paused before the file opened, or while it is out of sight", async () => {
  const play = vi.spyOn(player, "play").mockImplementation(() => {});
  await show({ autoPlay: true });
  await act(async () => { video().dispatchEvent(new Event("pause")); });
  await opens(60);
  expect(play).not.toHaveBeenCalled();
  // Hidden behind another player, or in a workspace that isn't in front, it doesn't start by itself.
  for (const props of [{ hidden: true }, { active: false }]) {
    await act(async () => root.render(null));
    await show({ autoPlay: true, ...props });
    await opens(60);
  }
  expect(play).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  await show({ autoPlay: true });
  await opens(60);
  expect(play).toHaveBeenCalledTimes(1);
});

/**
 * The video this player takes over from, attached to the transport. As in the window, a play or a pause shows on the
 * video at once and its event arrives afterwards: `heard` delivers the events still on their way.
 */
function videoBefore() {
  const el = document.createElement("video");
  document.body.append(el);
  let paused = true;
  const coming: string[] = [];
  vi.spyOn(el, "paused", "get").mockImplementation(() => paused);
  vi.spyOn(el, "play").mockImplementation(async () => { if (paused) { paused = false; coming.push("play"); } });
  vi.spyOn(el, "pause").mockImplementation(() => { if (!paused) { paused = true; coming.push("pause"); } });
  player.attach(el);
  return { el, heard: () => { for (const event of coming.splice(0)) el.dispatchEvent(new Event(event)); } };
}

it("stays paused when the editor paused just as it took over, before the video it replaces had said so", async () => {
  const play = vi.spyOn(player, "play").mockImplementation(() => {});
  const before = videoBefore();
  void before.el.play();
  before.heard();
  expect(usePlayerStore.getState().playing).toBe(true);
  // Esc on a card, the last call decided, Back to the video: the page pauses and brings this player up in one go.
  // The video is paused by then, though the store hasn't heard and still says playing.
  player.pause();
  expect([before.el.paused, usePlayerStore.getState().playing]).toEqual([true, true]);
  await show();
  await opens(60);
  expect(play).not.toHaveBeenCalled();
  before.el.remove();
});

it("plays on when it takes over from a video that is playing, also one paused and started again a moment before", async () => {
  // Played for real: its play ends the transport's handover, which would otherwise play the file a second time.
  const play = vi.spyOn(player, "play");
  // A new working cut, or its saved file, arriving while the video plays: nothing paused it.
  let before = videoBefore();
  void before.el.play();
  expect(usePlayerStore.getState().playing).toBe(false);
  await show();
  await opens(60);
  expect(play).toHaveBeenCalledTimes(1);
  before.el.remove();
  // Paused and started again, as when the next call's listen starts: it is playing, whatever it has said so far.
  await act(async () => root.render(null));
  before = videoBefore();
  void before.el.play();
  before.heard();
  player.pause();
  void before.el.play();
  await show();
  await opens(60);
  expect(play).toHaveBeenCalledTimes(2);
  before.el.remove();
});

it("is the player's video while it is on the page, and toggles on a click", async () => {
  const attach = vi.spyOn(player, "attach"), detach = vi.spyOn(player, "detach"), toggle = vi.spyOn(player, "toggle").mockImplementation(() => {});
  await show();
  expect(attach.mock.calls[0]?.[0]).toBe(video());
  expect(video().getAttribute("aria-label")).toBe("The video");
  await act(async () => video().click());
  expect(toggle).toHaveBeenCalledTimes(1);
  await act(async () => container.querySelector<HTMLElement>(".video-surface")!.click());
  expect(toggle).toHaveBeenCalledTimes(2);
  detach.mockClear();
  await act(async () => root.render(null));
  expect(detach).toHaveBeenCalled();
});

it("follows the player's mute, and keeps a parked video silent whatever it says", async () => {
  await show();
  expect(video().muted).toBe(false);
  await act(async () => usePlayerStore.getState().setMuted(true));
  expect(video().muted).toBe(true);
  await show({ parkedAt: 4 });
  await act(async () => usePlayerStore.getState().setMuted(false));
  expect(video().muted).toBe(true);
  await show();
  expect(video().muted).toBe(false);
});
