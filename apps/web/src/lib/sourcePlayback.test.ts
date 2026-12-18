// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { startAppLog, stopAppLog } from "./appLog";
import { player } from "./player";
import { openSourcePlayback } from "./sourcePlayback";
import { usePlayerStore } from "../stores/player";

function open(previewOnly = false) {
  const video = document.createElement("video");
  let paused = true;
  vi.spyOn(video, "paused", "get").mockImplementation(() => paused);
  vi.spyOn(video, "readyState", "get").mockReturnValue(4);
  vi.spyOn(video, "play").mockImplementation(async () => { paused = false; });
  vi.spyOn(video, "pause").mockImplementation(() => { paused = true; });
  const chunkUrl = vi.fn((index: number) => "/chunk/" + index);
  const event = (name: string) => video.dispatchEvent(new Event(name));
  const onState = vi.fn();
  const session = openSourcePlayback(video, { original: "/original", previewOnly, chunkUrl, start: 44, duration: 67, rate: 1.5, onState });
  event("loadedmetadata");
  return { video, session, event, chunkUrl, onState };
}
afterEach(() => { stopAppLog(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("never opens the HDR recording during SDR playback, including after a seek", () => {
  const { video, session, event } = open(true);
  expect(video.getAttribute("src")).toBe("/chunk/5");
  expect(video.currentTime).toBe(4);
  session.seek(17);
  event("loadedmetadata");
  expect(video.getAttribute("src")).toBe("/chunk/2");
  expect(video.currentTime).toBe(1);
  session.dispose();
});

it("uses only the original for smooth playback, short waits, pauses and seeks", async () => {
  vi.useFakeTimers();
  const { video, session, event, chunkUrl } = open();
  session.prepare(); await video.play();
  event("waiting");
  vi.advanceTimersByTime(300);
  event("playing");
  vi.advanceTimersByTime(2000);
  event("stalled"); session.seek(61); vi.advanceTimersByTime(2000);
  event("waiting"); session.pause(); vi.advanceTimersByTime(2000);
  expect(chunkUrl).not.toHaveBeenCalled();
  expect(video.getAttribute("src")).toBe("/original");
  session.dispose();
});

it("switches just the stalled window, preserves the source clock and rate, then retries the original", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response()));
  const { video, session, event, chunkUrl } = open();
  session.prepare(); await video.play();
  event("waiting"); event("stalled");
  await vi.advanceTimersByTimeAsync(1500);
  expect(chunkUrl.mock.calls).toEqual([[5]]);
  expect(session.sourceTime()).toBe(44);
  event("loadedmetadata");
  expect(video.currentTime).toBe(4);
  expect(video.playbackRate).toBe(1.5);
  session.seek(45);
  expect(video.currentTime).toBe(5);
  event("ended"); event("loadedmetadata");
  expect(video.getAttribute("src")).toBe("/original");
  expect(session.sourceTime()).toBe(48);
  session.dispose();
});

it("keeps the original running during a slow encode and ignores its result after a seek", async () => {
  vi.useFakeTimers();
  let finish!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
  const { video, session, event, chunkUrl } = open();
  session.prepare(); await video.play();
  event("waiting"); vi.advanceTimersByTime(1500);
  expect(chunkUrl).toHaveBeenCalledTimes(1);
  expect(video.getAttribute("src")).toBe("/original");
  session.seek(57);
  finish(new Response()); await Promise.resolve();
  expect(video.getAttribute("src")).toBe("/original");
  expect(session.sourceTime()).toBe(57);
  session.dispose();
});

it("waits for Play after a codec error, follows a distant seek and stops at the final chunk", () => {
  const { session, event, chunkUrl } = open();
  event("error");
  expect(chunkUrl).not.toHaveBeenCalled();
  session.prepare(); event("loadedmetadata");
  session.seek(65); event("loadedmetadata"); event("ended");
  expect(session.sourceTime()).toBe(65);
  expect(chunkUrl.mock.calls).toEqual([[5], [8]]);
  session.dispose();
});

it("loads the original again after a failed read, and takes it for unplayable only when it keeps failing", () => {
  const { video, session, event, chunkUrl, onState } = open();
  vi.spyOn(video, "error", "get").mockReturnValue({ code: 2 } as MediaError);
  session.seek(50);
  const set = vi.spyOn(video, "src", "set");
  event("error");
  expect(set.mock.calls).toEqual([["/original"]]);
  expect(session.sourceTime()).toBe(50);
  event("loadedmetadata");
  expect(video.currentTime).toBe(50);
  expect(onState).not.toHaveBeenCalledWith("failed");
  event("error");
  expect(set).toHaveBeenCalledTimes(2);
  event("loadedmetadata");
  // A third failure in a row is treated as before: prepared sections, from Play.
  event("error");
  expect(set).toHaveBeenCalledTimes(2);
  expect(chunkUrl).not.toHaveBeenCalled();
  session.prepare();
  expect(chunkUrl.mock.calls).toEqual([[6]]);
  session.dispose();
});

it("prepares one upcoming compatibility chunk while playing and drops stale lookahead on seek", async () => {
  const fetchChunk = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  vi.stubGlobal("fetch", fetchChunk);
  const { video, session, event } = open();
  event("error");
  session.prepare();
  await video.play();
  event("loadedmetadata");
  event("playing"); event("playing");
  expect(fetchChunk).toHaveBeenCalledExactlyOnceWith("/chunk/6", expect.objectContaining({ method: "HEAD" }));
  expect(video.getAttribute("src")).toBe("/chunk/5");
  const request = fetchChunk.mock.calls[0]![1]!.signal!;
  session.seek(65); event("loadedmetadata"); event("playing");
  expect(request.aborted).toBe(true);
  expect(fetchChunk).toHaveBeenCalledTimes(1);
  session.dispose();
});

it.each(["before", "after"])("shows a paused seek when the original decoder fails %s the drag", (order) => {
  vi.useFakeTimers();
  const { video, session, event, chunkUrl } = open();
  if (order === "before") event("error");
  session.seek(21, true);
  session.seek(58.125, true);
  if (order === "after") event("error");
  expect(session.sourceTime()).toBe(58.125);
  expect(chunkUrl).not.toHaveBeenCalled();
  if (order === "before") session.finishSeek();
  else vi.advanceTimersByTime(100);
  expect(chunkUrl.mock.calls).toEqual([[7]]);
  event("loadedmetadata");
  expect(video.currentTime).toBe(2.125);
  expect(session.sourceTime()).toBe(58.125);
  expect(video.play).not.toHaveBeenCalled();
  session.dispose();
});

it("detects sustained dropped frames even when the media clock keeps advancing", async () => {
  const { video, session, event, chunkUrl } = open();
  let frames = 100;
  const quality = () => ({ totalVideoFrames: frames, droppedVideoFrames: Math.max(0, frames - 130) });
  Object.defineProperty(video, "getVideoPlaybackQuality", { value: quality });
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response()));
  session.prepare(); await video.play(); event("timeupdate");
  frames += 45; clock.mockReturnValue(1600); event("timeupdate");
  await Promise.resolve();
  expect(chunkUrl.mock.calls).toEqual([[5]]);
  session.dispose();
});

it.each([
  ["the engine can't make it", () => Promise.resolve(new Response(null, { status: 503 })), "Error: Preview unavailable (503)"],
  ["the engine can't be reached", () => Promise.reject(new TypeError("Load failed")), "TypeError: Load failed"],
])("stays on the original when %s, logs it, and doesn't ask for that stretch again", async (_why, answer, reason) => {
  vi.useFakeTimers();
  const lines: string[] = [], levels: string[] = [];
  startAppLog((batch, level) => { lines.push(...batch); levels.push(level); });
  const fetchChunk = vi.fn<typeof fetch>(answer);
  vi.stubGlobal("fetch", fetchChunk);
  const { video, session, event, onState } = open();
  session.prepare(); await video.play();
  event("waiting");
  await vi.advanceTimersByTimeAsync(1500);
  expect(fetchChunk).toHaveBeenCalledExactlyOnceWith("/chunk/5", expect.objectContaining({ method: "HEAD" }));
  expect(video.getAttribute("src")).toBe("/original");
  expect(onState.mock.calls.map(call => call[0]).slice(-2)).toEqual(["loading", "ready"]);
  expect(lines).toEqual([expect.stringMatching(new RegExp(`^\\[playback\\] .* source chunk-failed chunk=5 error="${reason.replace(/[()]/g, "\\$&")}"$`))]);
  expect(levels).toEqual(["warn"]);
  // Another stall in the same stretch: the original is all there is.
  event("playing"); event("waiting");
  await vi.advanceTimersByTimeAsync(1500);
  expect(fetchChunk).toHaveBeenCalledTimes(1);
  session.dispose();
});

it("says playback carries on when a prepared section ends with another after it, and not at the file's end", () => {
  const { video, session, event } = open(true);
  session.prepare(); event("loadedmetadata");
  let ended = true;
  vi.spyOn(video, "ended", "get").mockImplementation(() => ended);
  // The transport hears the end after the section player has switched to the next section.
  const heard: boolean[] = [];
  video.addEventListener("ended", () => heard.push(session.continues()));
  event("ended");
  ended = false; event("loadedmetadata");
  // The final section ends: nothing carries on.
  session.seek(65); event("loadedmetadata");
  ended = true; event("ended");
  expect(heard).toEqual([true, false]);
  session.dispose();
});

it("never says paused between two prepared sections, so a finished copy that takes over there plays on", () => {
  const { video, session, event } = open(true);
  const ended = vi.spyOn(video, "ended", "get").mockReturnValue(false);
  player.attach(video, session);
  const said: boolean[] = [];
  const off = usePlayerStore.subscribe((now, was) => { if (now.playing !== was.playing) said.push(now.playing); });
  try {
    player.play(); event("play"); event("loadedmetadata"); event("playing");
    // The section plays out as in a browser: paused and ended at once, then `pause`, then `ended`.
    video.pause(); ended.mockReturnValue(true);
    event("pause"); event("ended");
    expect(video.getAttribute("src")).toBe("/chunk/6");
    expect(video.paused).toBe(false);
    ended.mockReturnValue(false);
    event("play"); event("loadedmetadata"); event("playing");
    expect(said).toEqual([true]);
    // The editor's own pause is still one, also on a section's last frame.
    ended.mockReturnValue(true);
    player.pause(); event("pause");
    expect(said).toEqual([true, false]);
  } finally { off(); player.detach(); session.dispose(); }
});

it.each([
  ["an HDR recording's section can't be made", true],
  ["neither an original nor its section can be read", false],
])("pauses the video when %s, so one press tries again", async (_why, previewOnly) => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
  const { video, session, event, onState } = open(previewOnly);
  session.prepare(); await video.play();
  if (!previewOnly) {
    // The original stutters, and its section can't be made: it plays on until it can't be read either.
    event("waiting");
    await vi.advanceTimersByTimeAsync(1500);
  }
  expect(video.paused).toBe(false);
  // A source that fails leaves the element playing in WebKit, and says nothing of a pause.
  event("error");
  expect(onState).toHaveBeenLastCalledWith("failed");
  expect(video.paused).toBe(true);
  session.dispose();
});
