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
  vi.useRealTimers();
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

async function reopenPlayingFile() {
  usePlayerStore.setState({ time: 12.5 });
  await show();
  await opens(60);
  const el = video();
  const paused = vi.spyOn(el, "paused", "get").mockReturnValue(false);
  const play = vi.spyOn(el, "play").mockResolvedValue();
  vi.spyOn(el, "load").mockImplementation(() => {
    paused.mockReturnValue(true);
    Object.defineProperty(el, "readyState", { configurable: true, value: 0 });
    usePlayerStore.getState().setTime(0);
  });
  await fails();
  return play;
}

it.each(["stop", "toggle"])("honors %s while a playing file reopens, even without a native pause event", async action => {
  const play = await reopenPlayingFile();
  expect(player.isPlaying()).toBe(true);
  if (action === "stop") player.shuttleStop();
  else player.toggle();
  await opens(60);
  expect(video().currentTime).toBe(12.5);
  expect(play).not.toHaveBeenCalled();
  expect(player.isPlaying()).toBe(false);
});

it("resumes only once at the saved position after two consecutive read failures", async () => {
  const play = await reopenPlayingFile();
  await fails();
  await opens(60);
  expect(video().currentTime).toBe(12.5);
  expect(play).toHaveBeenCalledTimes(1);
});

it("returns to paused if the window refuses playback after a reload without a pause event", async () => {
  const play = await reopenPlayingFile();
  play.mockRejectedValue(new DOMException("Playback refused", "NotAllowedError"));
  await opens(60);
  expect(play).toHaveBeenCalledTimes(1);
  expect(usePlayerStore.getState().playing).toBe(false);
});

it("leaves the comparison playhead alone when the underlying file finishes reopening", async () => {
  const play = await reopenPlayingFile();
  const giveBack = player.lendPlayhead({ pause() {} });
  try {
    usePlayerStore.getState().setTime(33);
    await opens(60);
    expect(usePlayerStore.getState().time).toBe(33);
    expect(play).not.toHaveBeenCalled();
  } finally {
    giveBack();
  }
});

it("does not restart an inactive file if its workspace changed during the reload", async () => {
  const play = await reopenPlayingFile();
  await show({ active: false });
  await opens(60);
  expect(play).not.toHaveBeenCalled();
});

it("resumes from the newest click if the editor scrubs while the file reopens", async () => {
  const play = await reopenPlayingFile();
  player.seek(34);
  await opens(60);
  expect(video().currentTime).toBe(34);
  expect(play).toHaveBeenCalledTimes(1);
});

async function playingFile() {
  await show();
  await opens(60);
  const el = video();
  Object.defineProperty(el, "readyState", { configurable: true, value: 4 });
  const paused = vi.spyOn(el, "paused", "get").mockReturnValue(false);
  let time = 26.8214;
  vi.spyOn(el, "currentTime", "get").mockImplementation(() => time);
  const pause = vi.spyOn(el, "pause").mockImplementation(() => {});
  const play = vi.spyOn(el, "play").mockResolvedValue();
  const send = (name: string) => { el.dispatchEvent(new Event(name)); };
  vi.useFakeTimers();
  send("playing");
  return { pause, play, paused, send, advance: (seconds: number) => { time += seconds; } };
}

it("restarts a ready file stuck on its first picture once, at the exact media clock", async () => {
  const { pause, play, send, advance } = await playingFile();
  // A fast Play, Pause, Play in WebKit reported playing twice but moved only a tenth of a millisecond.
  send("pause");
  send("play");
  send("playing");
  advance(0.08);
  vi.advanceTimersByTime(300);
  advance(0.0001);
  vi.advanceTimersByTime(600);
  expect(play).not.toHaveBeenCalled();
  vi.advanceTimersByTime(100);
  expect(pause).toHaveBeenCalledTimes(1);
  expect(play).toHaveBeenCalledTimes(1);
  expect(video().currentTime).toBeCloseTo(26.9015, 5);
  usePlayerStore.getState().setShuttleRate(2);
  send("pause");
  expect(usePlayerStore.getState().shuttleRate).toBe(2);
  send("play");
  send("playing");
  vi.advanceTimersByTime(5000);
  expect(play).toHaveBeenCalledTimes(1);
  // A later jump to another stalled position can recover independently.
  send("seeking");
  advance(12);
  usePlayerStore.getState().setTime(video().currentTime, true);
  send("seeked");
  vi.advanceTimersByTime(1000);
  expect(play).toHaveBeenCalledTimes(2);
});

it.each(["moving", "paused", "seeking", "buffering", "hidden", "detached"])(
  "leaves a %s file alone after it reported playing", async state => {
    const { play, paused, advance, send } = await playingFile();
    vi.advanceTimersByTime(300);
    if (state === "moving") advance(0.03);
    if (state === "paused") paused.mockReturnValue(true); // The native pause event can arrive later.
    if (state === "seeking") send("seeking");
    if (state === "buffering") Object.defineProperty(video(), "readyState", { value: 2 });
    if (state === "hidden") await show({ hidden: true });
    if (state === "detached") player.detach();
    vi.advanceTimersByTime(2000);
    expect(play).not.toHaveBeenCalled();
  },
);

it("checks again when a hidden window returns without a fresh playing event", async () => {
  const { play } = await playingFile();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  vi.advanceTimersByTime(1000);
  expect(play).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  vi.advanceTimersByTime(1000);
  expect(play).toHaveBeenCalledTimes(1);
});

it("does not retry an earlier play after another click, even before the native seek event", async () => {
  const { play } = await playingFile();
  usePlayerStore.getState().setTime(5, true);
  vi.advanceTimersByTime(1000);
  expect(play).not.toHaveBeenCalled();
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

it("opens, and loads again, at the shuttle's speed while it runs, and goes back to the chosen one after", async () => {
  usePlayerStore.setState({ rate: 1.5 });
  await show();
  const el = video();
  await act(async () => { player.shuttleForward(); player.shuttleForward(); });
  await opens(60);
  expect([usePlayerStore.getState().shuttleRate, el.playbackRate]).toEqual([2, 2]);
  // Loading a file puts its speed back to the element's default.
  vi.spyOn(el, "load").mockImplementation(() => { el.playbackRate = el.defaultPlaybackRate; });
  await fails();
  await opens(60);
  expect([usePlayerStore.getState().shuttleRate, el.playbackRate]).toEqual([2, 2]);
  await act(async () => player.shuttleStop());
  expect(el.playbackRate).toBe(1.5);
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

async function holdFixture(playing: boolean) {
  await show();
  await opens(60);
  const el = video();
  Object.defineProperty(el, "readyState", { configurable: true, value: 4 });
  vi.spyOn(el, "paused", "get").mockImplementation(() => !playing);
  vi.spyOn(el, "play").mockImplementation(async () => { playing = true; el.dispatchEvent(new Event("play")); });
  vi.spyOn(el, "pause").mockImplementation(() => { playing = false; el.dispatchEvent(new Event("pause")); });
  vi.useFakeTimers();
  const pointer = (type: string, target: EventTarget = el, pointerId = 3) => act(async () => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId, isPrimary: true, button: 0 }));
  });
  const click = () => act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
  const wait = (ms = 300) => act(async () => { vi.advanceTimersByTime(ms); });
  return { el, pointer, click, wait };
}

it("keeps a short click and temporarily plays a paused picture at the chosen fast speed", async () => {
  const { el, pointer, click, wait } = await holdFixture(false);
  usePlayerStore.setState({ speedUpRate: 2 });
  await pointer("pointerdown");
  await wait(299);
  expect(el.paused).toBe(true);
  await wait(1);
  expect([el.paused, el.playbackRate, usePlayerStore.getState().rate]).toEqual([false, 2, 2]);
  await pointer("pointerup");
  await click();
  expect([el.paused, el.playbackRate, usePlayerStore.getState().speedUpRate]).toEqual([true, 1, 2]);
  await pointer("pointerdown");
  await wait(100);
  await pointer("pointerup");
  await click();
  await wait();
  expect([el.paused, el.playbackRate]).toEqual([false, 1]);
});

it("restores the previous speed while still playing, even on release outside the picture", async () => {
  const { el, pointer, click, wait } = await holdFixture(true);
  player.setRate(1.25);
  await pointer("pointerdown");
  await wait();
  expect(el.playbackRate).toBe(1.5);
  await pointer("pointerup", window, 4);
  expect(el.playbackRate).toBe(1.5);
  await pointer("pointerup", window);
  await click();
  expect([el.paused, el.playbackRate, el.defaultPlaybackRate]).toEqual([false, 1.25, 1.25]);
  expect(el.pause).not.toHaveBeenCalled();
});

it.each(["blur", "pointercancel", "lostpointercapture", "unmount"])("clears a hold on %s", async reason => {
  const { el, pointer, wait } = await holdFixture(true);
  await pointer("pointerdown");
  await wait();
  expect(el.playbackRate).toBe(1.5);
  if (reason === "unmount") await act(async () => root.render(null));
  else if (reason === "blur") await act(async () => { window.dispatchEvent(new Event("blur")); });
  else await pointer(reason, el.closest(".video-surface")!);
  expect(usePlayerStore.getState().rate).toBe(1);
});

it("cancels a pending press when the player loses focus and leaves the next click alone", async () => {
  const { el, pointer, click, wait } = await holdFixture(false);
  await pointer("pointerdown");
  await act(async () => { window.dispatchEvent(new Event("blur")); });
  await wait();
  expect(el.play).not.toHaveBeenCalled();
  await pointer("pointerdown");
  await pointer("pointerup");
  await click();
  expect(el.paused).toBe(false);
});

it("does not restart playback after a pause during a hold", async () => {
  const { el, pointer, click, wait } = await holdFixture(true);
  await pointer("pointerdown");
  await wait();
  await act(async () => player.toggle());
  await pointer("pointerup");
  await click();
  expect([el.paused, el.playbackRate]).toEqual([true, 1]);
  expect(el.play).not.toHaveBeenCalled();
});

it("leaves a faster speed alone and respects a new choice while held", async () => {
  const { el, pointer, click, wait } = await holdFixture(true);
  player.setRate(2.5);
  await pointer("pointerdown");
  await wait();
  expect(el.playbackRate).toBe(2.5);
  await pointer("pointerup");
  await click();
  expect(el.paused).toBe(false);
  player.setRate(1);
  await pointer("pointerdown");
  await wait();
  player.setRate(2);
  await pointer("pointerup");
  await click();
  expect([el.paused, el.playbackRate]).toEqual([false, 2]);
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

it("releases a discarded preview's file without reloading it when promoted to the player", async () => {
  await show({ parkedAt: 2 });
  const el = video();
  const load = vi.spyOn(el, "load").mockImplementation(() => {});
  await show();
  expect(video()).toBe(el);
  expect(el.getAttribute("src")).toBe("/renders/r1/file");
  expect(load).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  expect(el.hasAttribute("src")).toBe(false);
  expect(load).toHaveBeenCalledTimes(1);
});
