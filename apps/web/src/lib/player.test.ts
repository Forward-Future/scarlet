// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../stores/player";
import { startAppLog, stopAppLog } from "./appLog";
import { pauseForScrub, player } from "./player";
import { joinClock } from "./joinClock";

const FPS = 30;
// After for a cut from 10 to 70 s: two seconds of lead-in, the join, three seconds after it.
const AFTER = { start: 8, end: 73, skips: [{ start: 10, end: 70, removed: true }] };

let video: HTMLVideoElement;
let release: (() => void) | undefined;

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
  usePlayerStore.setState({ time: 0, duration: 120, playing: false, rate: 1, speedUpRate: 1.5, scrubGesture: undefined });
  video = document.createElement("video");
  document.body.append(video);
  player.attach(video);
});

afterEach(() => {
  release?.();
  release = undefined;
  player.detach();
  video.remove();
  vi.restoreAllMocks();
});

/** Let playback reach a point, as a timeupdate while playing. */
function reach(time: number) {
  video.currentTime = time;
  video.dispatchEvent(new Event("timeupdate"));
}

it("plays straight on from where the footage resumes, without pausing, on the reading nearest the cut", () => {
  release = player.audition(AFTER, FPS);
  expect(video.currentTime).toBe(8);
  expect(video.paused).toBe(false);
  reach(9.9);
  reach(9.96);
  expect(video.currentTime).toBe(9.96);
  // Half a reading from the cut: this is the nearest one.
  reach(9.99);
  expect(video.currentTime).toBe(70);
  expect(video.paused).toBe(false);
  expect(usePlayerStore.getState().time).toBe(70);
  // Just after the join the clock can read a hair early. That is not removed footage.
  reach(69.995);
  expect(video.currentTime).toBe(69.995);

  reach(72);
  reach(73.02);
  expect(video.paused).toBe(true);
  expect(usePlayerStore.getState().time).toBe(73);
  // Play carries on from where the listen stopped, and nothing stops it again.
  player.play();
  expect(video.currentTime).toBe(73);
  expect(video.paused).toBe(false);
  reach(80);
  reach(80.5);
  expect(video.paused).toBe(false);
  expect(usePlayerStore.getState().time).toBe(80.5);
});

it("plays through a rendered join that sits a fraction of a frame off the cut, without seeking", () => {
  // The cut reads 10–70 s, and the rendered version's join was rounded to 10.0006–70 s.
  player.setJoins(video, joinClock([{ start: 10.0006, end: 70 }], 120));
  release = player.audition(AFTER, FPS);
  expect(video.currentTime).toBe(8);
  reach(9.96);
  reach(9.99);
  // The media has no cut footage: the join plays on without a seek that would say the next word twice.
  expect(video.currentTime).toBe(9.99);
  reach(10.02);
  expect(video.currentTime).toBe(10.02);
  expect(video.paused).toBe(false);
  expect(usePlayerStore.getState().time).toBeCloseTo(70.02, 2);
});

it("checks only nearby skips while playing on through a thousand rendered cuts", () => {
  const cuts = Array.from({ length: 1000 }, (_, i) => ({ start: 10 + i * 3, end: 11 + i * 3 }));
  const clock = joinClock(cuts, 3030);
  let checks = 0;
  player.setJoins(video, { ...clock, removed: clock.removed.map(r => ({
    get start() { checks++; return r.start; }, end: r.end,
  })) });
  release = player.audition({ start: 8, end: 14, skips: [{ ...cuts[0]!, removed: true }], beyond: cuts.slice(1), through: true }, FPS);
  checks = 0;
  for (let i = 0; i < 60; i++) reach(2000 + i / 60);
  expect(checks).toBeLessThan(cuts.length * 2);
  expect(video.paused).toBe(false);
});

it("updates the joined skips when the media changes and still steps over pending cuts", () => {
  player.setJoins(video, joinClock(AFTER.skips, 120));
  release = player.audition({ ...AFTER, through: true, beyond: [{ start: 90, end: 100 }] }, FPS);
  reach(9.96);
  reach(9.99);
  expect(video.currentTime).toBe(9.99);
  // The second cut is still in the media. Its view time 90 is media time 30.
  reach(30.1);
  expect(video.currentTime).toBeCloseTo(40);
  player.setJoins(video, joinClock([], 120));
  reach(10.1);
  expect(video.currentTime).toBe(70);
});

it("stops at the listen's end only once: stepped back and played again, it runs through the end", () => {
  release = player.audition(AFTER, FPS);
  reach(72);
  reach(73.02);
  expect(video.paused).toBe(true);
  // ← from the stop, then Play: the join plays again, and the video carries on past where the listen ended.
  player.seek(71, true);
  player.play();
  reach(72.9);
  reach(73.02);
  reach(75);
  expect(video.paused).toBe(false);
  expect(usePlayerStore.getState().time).toBe(75);
});

it("steps over footage removed beyond the listen once the editor plays on", () => {
  // Another cut of the pass, 90 to 100 s, is out of the video as it runs now too.
  release = player.audition({ ...AFTER, beyond: [{ start: 90, end: 100 }] }, FPS);
  reach(72);
  reach(73.02);
  player.play();
  reach(89.9);
  reach(89.99);
  expect(video.currentTime).toBe(100);
  expect(video.paused).toBe(false);
  // A seek into it lands where the footage resumes, as in the listen's own cut.
  usePlayerStore.setState({ scrubGesture: new AbortController().signal });
  player.seek(95, true);
  expect(usePlayerStore.getState().time).toBe(100);
  usePlayerStore.setState({ scrubGesture: undefined });
});

it("plays on past the listen's end from a point picked on the timeline while it plays", () => {
  release = player.audition(AFTER, FPS);
  reach(8.5);
  press(71);
  expect(video.paused).toBe(false);
  reach(72.9);
  reach(73.02);
  reach(74);
  expect(video.paused).toBe(false);
  expect(usePlayerStore.getState().time).toBe(74);
});

it("plays a listen the editor started from a point on the timeline until they pause it", () => {
  release = player.audition({ start: 8, end: 72, skips: [], from: 30, through: true }, FPS);
  expect(video.currentTime).toBe(30);
  reach(71.9);
  reach(72.02);
  reach(73);
  expect(video.paused).toBe(false);
});

it.each([false, true])("replays the last cut when native media ends between clock readings (joined: %s)", joined => {
  const duration = 73;
  vi.spyOn(video, "duration", "get").mockReturnValue(joined ? 13 : duration);
  video.dispatchEvent(new Event("loadedmetadata"));
  if (joined) player.setJoins(video, joinClock(AFTER.skips, duration));
  release = player.audition(AFTER, FPS);
  reach(video.duration - 0.15);
  video.pause();
  video.currentTime = video.duration;
  vi.spyOn(video, "ended", "get").mockReturnValue(true);
  video.dispatchEvent(new Event("ended"));
  player.toggle();
  expect(video.currentTime).toBe(AFTER.start);
  expect(video.paused).toBe(false);
});

it.each([false, true])("handles a final reading past the cut preview's stop (sought past it: %s)", soughtPast => {
  vi.spyOn(video, "duration", "get").mockReturnValue(73.15);
  video.dispatchEvent(new Event("loadedmetadata"));
  release = player.audition(AFTER, FPS);
  if (soughtPast) player.seek(73.10, true);
  reach(soughtPast ? 73.12 : 72.95);
  video.pause();
  video.currentTime = video.duration;
  vi.spyOn(video, "ended", "get").mockReturnValue(true);
  video.dispatchEvent(new Event("ended"));
  player.toggle();
  // Short of the video's end, Play carries on from the stop. At the end there is nothing left: it plays the listen again.
  expect(video.currentTime).toBe(soughtPast ? video.duration : AFTER.end);
});

it("does not restart an audition when a fallback section ends before the full video", () => {
  let sourceTime = 72.85;
  const seek = vi.fn();
  player.detach();
  player.attach(video, { duration: 120, sourceTime: () => sourceTime, prepare() {}, seek });
  release = player.audition(AFTER, FPS);
  reach(3.85);
  sourceTime = 73;
  video.pause();
  vi.spyOn(video, "ended", "get").mockReturnValue(true);
  video.dispatchEvent(new Event("ended"));
  seek.mockClear();
  player.toggle();
  expect(seek).not.toHaveBeenCalled();
});

it("lets the timeline scrub anywhere during a listen, closing up the removed footage on After", () => {
  release = player.audition(AFTER, FPS);
  player.pause();
  // Outside the listen: no longer held to the piece that's playing.
  player.seek(2, true);
  expect(video.currentTime).toBe(2);
  expect(usePlayerStore.getState().time).toBe(2);
  player.seek(95, true);
  expect(usePlayerStore.getState().time).toBe(95);

  // A click or drag into the removed footage lands where it resumes.
  usePlayerStore.setState({ scrubGesture: new AbortController().signal });
  player.seek(30, true);
  expect(usePlayerStore.getState().time).toBe(70);
  player.seek(12, true);
  expect(usePlayerStore.getState().time).toBe(70);
  usePlayerStore.setState({ scrubGesture: undefined });
  // A key stepping back from the join lands just before the cut instead of sticking.
  player.seek(69, true);
  expect(usePlayerStore.getState().time).toBe(10);
  player.seek(11, true);
  expect(usePlayerStore.getState().time).toBe(70);
});

it("plays on past the listen's end after a seek beyond it", () => {
  release = player.audition(AFTER, FPS);
  player.seek(80, true);
  reach(80.5);
  reach(81);
  expect(video.paused).toBe(false);
  expect(usePlayerStore.getState().time).toBe(81);
});

/** A press on the timeline at `time`, released without moving, or a range marked on the ruler that ends there. */
function press(time: number, marked = false) {
  const gesture = new AbortController();
  const finish = pauseForScrub(gesture.signal);
  player.seek(time, true);
  gesture.abort();
  finish({ marked });
}

it("plays from a point picked on the timeline after the listen ran to its end", () => {
  release = player.audition(AFTER, FPS);
  reach(72);
  reach(73.02);
  expect(video.paused).toBe(true);
  // The listen stopped by itself. A press elsewhere plays from there, not from the listen's top.
  press(90);
  expect(video.currentTime).toBe(90);
  expect(video.paused).toBe(false);

  // Paused by the editor, a press only moves.
  player.pause();
  press(40);
  expect(usePlayerStore.getState().time).toBe(70);
  expect(video.paused).toBe(true);
});

it("plays from a point picked in an edit's passage after it ran to its end", () => {
  release = player.previewRange({ start: 40, end: 50 }, FPS);
  reach(49);
  reach(50.02);
  expect(video.paused).toBe(true);
  expect(usePlayerStore.getState().time).toBe(50);
  press(44);
  expect(video.currentTime).toBe(44);
  expect(video.paused).toBe(false);

  // A press that leaves it at the end by hand is not a passage that ran out.
  player.pause();
  press(50);
  expect(video.paused).toBe(true);
  press(44);
  expect(video.paused).toBe(true);
});

it("steps over a waiting call's footage in an edit's passage, and plays on to the passage's end", () => {
  release = player.previewRange({ start: 40, end: 50 }, FPS, undefined, false, false, [{ start: 43, end: 46 }]);
  reach(42.9);
  reach(43.01);
  expect(video.currentTime).toBe(46);
  expect(video.paused).toBe(false);
  reach(49);
  reach(50.02);
  expect(video.paused).toBe(true);
  expect(usePlayerStore.getState().time).toBe(50);
});

it("leaves a listen or passage that ran to its end paused when the editor marks a range, and plays one that was playing", () => {
  release = player.previewRange({ start: 40, end: 50 }, FPS);
  reach(49);
  reach(50.02);
  expect(video.paused).toBe(true);
  press(44, true);
  expect(video.currentTime).toBe(44);
  expect(video.paused).toBe(true);

  player.play();
  expect(video.paused).toBe(false);
  press(46, true);
  expect(video.paused).toBe(false);
});

/**
 * The window's own timing: a play or a pause shows on the video at once, and its event arrives afterwards.
 * The returned function delivers the events still on their way.
 */
function windowTiming() {
  let paused = true;
  const coming: string[] = [];
  vi.spyOn(video, "paused", "get").mockImplementation(() => paused);
  vi.spyOn(video, "play").mockImplementation(async () => { if (paused) { paused = false; coming.push("play"); } });
  vi.spyOn(video, "pause").mockImplementation(() => { if (!paused) { paused = true; coming.push("pause"); } });
  return () => { for (const event of coming.splice(0)) video.dispatchEvent(new Event(event)); };
}

it("keeps playing from the last rapid click even before the window reports Play", () => {
  const heard = windowTiming();
  player.play();
  press(75);
  press(12);
  heard();
  expect([video.paused, video.currentTime]).toEqual([false, 12]);
  expect(usePlayerStore.getState().playing).toBe(true);
});

it("keeps a newer click playing while it buffers if the previous play is interrupted", async () => {
  let interrupt!: (error: Error) => void;
  const firstPlay = new Promise<void>((_, reject) => { interrupt = reject; });
  const play = video.play.bind(video);
  vi.spyOn(video, "play").mockImplementationOnce(() => {
    void play();
    return firstPlay;
  });
  let ready!: () => void;
  const nextBuffer = new Promise<void>(resolve => { ready = resolve; });
  const bufferThrough = vi.fn().mockResolvedValueOnce(undefined).mockReturnValue(nextBuffer);
  player.detach();
  player.attach(video, {
    duration: 120, prepare() {}, seek() {},
    startBuffer: () => ({ start: video.currentTime, end: video.currentTime + 1 }),
    bufferThrough,
  });
  player.play();
  await Promise.resolve();
  expect(video.paused).toBe(false);
  press(42);
  expect(bufferThrough).toHaveBeenCalledTimes(2);
  interrupt(new DOMException("The seek interrupted playback", "AbortError"));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(player.isPlaying()).toBe(true);
  expect(usePlayerStore.getState().playing).toBe(true);
  ready();
  await nextBuffer;
  expect([video.paused, video.currentTime]).toEqual([false, 42]);
});

it("stays paused when the editor clicks before the window reports Pause", () => {
  const heard = windowTiming();
  player.play();
  heard();
  player.pause();
  press(42);
  heard();
  expect([video.paused, video.currentTime]).toEqual([true, 42]);
  expect(usePlayerStore.getState().playing).toBe(false);
});

function fileScrub(fps = 30000 / 1001) {
  video.src = "/preview.mp4";
  const callbacks: VideoFrameRequestCallback[] = [];
  const cancel = vi.fn();
  Object.defineProperties(video, {
    requestVideoFrameCallback: { value: (cb: VideoFrameRequestCallback) => callbacks.push(cb) },
    cancelVideoFrameCallback: { value: cancel },
  });
  const gesture = new AbortController();
  const finish = pauseForScrub(gesture.signal, fps);
  const present = (index: number, mediaTime: number) => callbacks[index]!(0, { mediaTime } as VideoFrameCallbackMetadata);
  return { cancel, present, release() { gesture.abort(); finish(); } };
}

it("waits for a file picture before sending the last drag position, even if seeked came first", () => {
  const drag = fileScrub();
  player.seek(10.19, true);
  video.dispatchEvent(new Event("seeked"));
  player.seek(11.19, true);
  player.seek(11.99, true);
  drag.release();
  video.dispatchEvent(new Event("timeupdate"));
  expect(video.currentTime).toBe(10.19);
  expect(usePlayerStore.getState().time).toBe(11.99);
  expect(player.scrubPresentation(video)).toBeNull();
  drag.present(0, 2); // A callback from before the drag is still on its way.
  expect(video.currentTime).toBe(10.19);
  drag.present(1, 10.1768);
  expect(video.currentTime).toBe(11.99);
  drag.present(2, 11.9786);
  expect(player.scrubPresentation(video)).toBe(11.9786);
  expect(video.paused).toBe(true);
});

it("commits a paused drag even without a frame callback and ignores the stale callback", () => {
  vi.useFakeTimers();
  try {
    const drag = fileScrub();
    player.seek(10, true);
    player.seek(15, true);
    drag.release();
    vi.advanceTimersByTime(100);
    expect(video.currentTime).toBe(15);
    expect(drag.cancel).toHaveBeenCalledWith(1);
    drag.present(0, 10);
    expect(player.scrubPresentation(video)).toBeNull();
    player.seek(28);
    drag.present(1, 15);
    vi.advanceTimersByTime(500);
    expect(video.currentTime).toBe(28);
    expect(player.scrubPresentation(video)).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

it("starts immediately at the final drag position when Play overtakes the decoder", () => {
  const drag = fileScrub();
  player.seek(9, true);
  player.seek(37, true);
  drag.release();
  player.play();
  expect([video.currentTime, video.paused]).toEqual([37, false]);
  drag.present(0, 9);
  expect(player.scrubPresentation(video)).toBeUndefined();
  expect(video.currentTime).toBe(37);
});

it("coalesces a fast file scrub without letting stale events move the playhead and commits the release immediately", () => {
  const gesture = new AbortController();
  const finish = pauseForScrub(gesture.signal);
  let seeking = false, at = 0;
  const seek = vi.fn((time: number) => { at = time; seeking = true; });
  Object.defineProperties(video, {
    currentTime: { get: () => at, set: seek },
    seeking: { get: () => seeking },
  });
  for (let t = 1; t <= 24; t++) {
    player.seek(t, true);
    video.dispatchEvent(new Event("timeupdate"));
    expect(usePlayerStore.getState().time).toBe(t);
    if (t % 4 === 0 && t < 24) {
      seeking = false;
      video.dispatchEvent(new Event("seeked"));
      expect(at).toBe(t);
    }
  }
  gesture.abort();
  finish();
  expect(at).toBe(24);
  expect(seek.mock.calls.flat()).toEqual([1, 4, 8, 12, 16, 20, 24]);
});

it("pauses for a press on the timeline and plays on from its release, and tells the store of each when the video does", () => {
  const heard = windowTiming();
  player.play();
  expect(video.paused).toBe(false);
  heard();
  expect(usePlayerStore.getState().playing).toBe(true);
  const gesture = new AbortController();
  const finish = pauseForScrub(gesture.signal);
  expect(video.paused).toBe(true);
  // The store's flag is the video's own events' to change. A press outside an open edit's passage reads it at this
  // moment, before the pause has been heard, and so plays on at once from the point pressed.
  expect(usePlayerStore.getState().playing).toBe(true);
  heard();
  expect(usePlayerStore.getState().playing).toBe(false);
  player.seek(40, true);
  gesture.abort();
  finish();
  expect([video.paused, video.currentTime]).toEqual([false, 40]);
  heard();
  expect(usePlayerStore.getState().playing).toBe(true);
});

it("jumps over a long Before's middle as it plays, but plays the middle after a seek into it", () => {
  release = player.audition({ start: 8, end: 72, skips: [{ start: 13, end: 67 }] }, FPS);
  reach(12);
  reach(13.1);
  expect(video.currentTime).toBe(67);
  expect(video.paused).toBe(false);

  player.seek(40, true);
  reach(40.5);
  reach(41);
  expect(usePlayerStore.getState().time).toBe(41);
  expect(video.paused).toBe(false);
});

it("ends the listen on release, and a thread preview takes over the transport", () => {
  release = player.audition(AFTER, FPS);
  release();
  release = undefined;
  expect(video.paused).toBe(true);
  player.seek(30, true);
  expect(usePlayerStore.getState().time).toBe(30);

  release = player.audition(AFTER, FPS);
  const preview = player.previewRange({ start: 40, end: 50 }, FPS);
  // A passage, like a listen, lets the playhead go anywhere.
  player.seek(60, true);
  expect(usePlayerStore.getState().time).toBe(60);
  preview();
});

it("stops an edit's passage at its end once, as a cut's listen: Play carries on from there and nothing stops it again", () => {
  release = player.previewRange({ start: 40, end: 50 }, FPS);
  expect(video.currentTime).toBe(40);
  reach(49);
  reach(50.02);
  expect(video.paused).toBe(true);
  expect(usePlayerStore.getState().time).toBe(50);
  player.play();
  expect(video.currentTime).toBe(50);
  expect(video.paused).toBe(false);
  reach(55);
  reach(56);
  expect(video.paused).toBe(false);
  expect(usePlayerStore.getState().time).toBe(56);
  // Stepped back into it and played again, it runs through its end.
  player.seek(45, true);
  reach(49);
  reach(51);
  expect(video.paused).toBe(false);
});

it("plays on past an edit's passage from a point picked on the timeline, inside it or after it", () => {
  release = player.previewRange({ start: 40, end: 50 }, FPS);
  reach(42);
  press(47);
  expect(video.paused).toBe(false);
  reach(49);
  reach(51);
  expect(video.paused).toBe(false);
  expect(usePlayerStore.getState().time).toBe(51);

  release();
  release = player.previewRange({ start: 40, end: 50 }, FPS);
  reach(42);
  press(53);
  expect(video.currentTime).toBe(53);
  expect(video.paused).toBe(false);
  reach(54);
  expect(video.paused).toBe(false);
});

it("lets a skip past an edit's passage play on, and one before it play into it and stop at its end", () => {
  release = player.previewRange({ start: 40, end: 50 }, FPS);
  player.seek(55, true);
  reach(55.5);
  reach(56);
  expect(video.paused).toBe(false);
  player.seek(35, true);
  reach(49);
  reach(50.02);
  expect(video.paused).toBe(true);
});

it("plays After from media with the cut already out, running through the join without a seek", () => {
  // The media is the version the cut made: 10–70 s is gone, so its 10 s is the join. The transport keeps the version before.
  player.setJoins(video, joinClock([{ start: 10, end: 70 }], 120));
  expect(usePlayerStore.getState().duration).toBe(120);
  release = player.audition(AFTER, FPS);
  expect(video.currentTime).toBe(8);
  expect(usePlayerStore.getState().time).toBe(8);
  // Half a reading from the cut, where a listen on the uncut media would seek: here nothing moves the media.
  reach(9.96);
  reach(9.99);
  expect(video.currentTime).toBe(9.99);
  expect(usePlayerStore.getState().time).toBe(9.99);
  // Playback crosses the join inside the rendered media, and the playhead moves to where the footage resumes.
  reach(10.02);
  expect(video.currentTime).toBe(10.02);
  expect(video.paused).toBe(false);
  expect(usePlayerStore.getState().time).toBeCloseTo(70.02, 6);
  reach(12.9);
  reach(13.02);
  expect(video.paused).toBe(true);
  expect(usePlayerStore.getState().time).toBe(73);

  // Seeks are in the transport's clock. A point inside the removed footage lands on the join.
  usePlayerStore.setState({ scrubGesture: new AbortController().signal });
  player.seek(30, true);
  usePlayerStore.setState({ scrubGesture: undefined });
  expect(usePlayerStore.getState().time).toBe(70);
  expect(video.currentTime).toBe(10);
  player.seek(95, true);
  expect(video.currentTime).toBe(35);
  expect(player.mediaTime(95)).toBe(35);

  // A new element plays its own clock until it's given one.
  player.detach();
  player.attach(video);
  expect(player.mediaTime(95)).toBe(95);
});

it("takes up the same listen again where it is, and leaves it paused if the editor paused it", () => {
  release = player.audition(AFTER, FPS);
  reach(9);
  player.pause();
  // The working cut changed under the open edit: the listen is set up again, not chosen again.
  release();
  release = player.audition({ ...AFTER }, FPS, true);
  expect(video.paused).toBe(true);
  expect(usePlayerStore.getState().time).toBe(9);
  // Chosen again by the editor, it plays from its top.
  release();
  release = player.audition(AFTER, FPS);
  expect(video.paused).toBe(false);
  expect(video.currentTime).toBe(8);
});

it("carries on playing a listen that was playing when it was set up again", () => {
  release = player.audition(AFTER, FPS);
  reach(9);
  release();
  expect(video.paused).toBe(true);
  release = player.audition({ ...AFTER }, FPS, true);
  expect(video.paused).toBe(false);
  expect(video.currentTime).toBe(9);
  // A pause in between is the editor's, and it holds.
  release();
  player.pause();
  release = player.audition({ ...AFTER }, FPS, true);
  expect(video.paused).toBe(true);
});

it("keeps a finished listen finished when it is set up again, so Play carries on from its end", () => {
  release = player.audition(AFTER, FPS);
  reach(72);
  reach(73.02);
  release();
  release = player.audition({ ...AFTER }, FPS, true);
  expect(video.paused).toBe(true);
  player.play();
  expect(video.currentTime).toBe(73);
  expect(video.paused).toBe(false);
});

it("takes up an edit's passage again without replaying it", () => {
  let preview = player.previewRange({ start: 40, end: 50 }, FPS);
  expect(video.paused).toBe(false);
  reach(44);
  player.pause();
  preview();
  preview = player.previewRange({ start: 40, end: 50 }, FPS, undefined, true);
  expect(video.paused).toBe(true);
  expect(usePlayerStore.getState().time).toBe(44);
  preview();
});

it("leaves the playhead to a clip playing over the monitor, stops that clip with the video, and takes up from where the clip got to", () => {
  player.play();
  reach(13);
  expect(usePlayerStore.getState().time).toBe(13);
  const clip = { pause: vi.fn() };
  const takeBack = player.lendPlayhead(clip);
  expect(video.paused).toBe(true);
  expect(clip.pause).not.toHaveBeenCalled();
  // The clip starts at the top of its passage. The media's own pause and seek land late, and its clock still reads
  // where it stopped: none of them puts the playhead back there.
  usePlayerStore.getState().setTime(11.5);
  video.dispatchEvent(new Event("pause"));
  video.dispatchEvent(new Event("seeked"));
  reach(13.2);
  expect(usePlayerStore.getState().time).toBe(11.5);
  // Whatever stops the video stops the clip, a press on the timeline included.
  player.pause();
  expect(clip.pause).toHaveBeenCalledTimes(1);
  press(11.5);
  expect(clip.pause).toHaveBeenCalledTimes(2);
  // Handed back, the media goes to where the clip got to, its clock is read again, and a pause is its own.
  usePlayerStore.getState().setTime(14);
  takeBack();
  expect(video.currentTime).toBe(14);
  reach(15);
  expect(usePlayerStore.getState().time).toBe(15);
  player.pause();
  expect(clip.pause).toHaveBeenCalledTimes(2);
  // A clip that took the playhead since keeps it when an earlier one lets go late.
  const next = { pause: vi.fn() };
  const nextBack = player.lendPlayhead(next);
  takeBack();
  usePlayerStore.getState().setTime(3);
  reach(15.5);
  expect(usePlayerStore.getState().time).toBe(3);
  nextBack();
});

it("logs a play the window refused as a failure, and one a pause cut short as nothing more than that", async () => {
  const lines: string[] = [], levels: string[] = [];
  startAppLog((batch, level) => { for (const line of batch) { lines.push(line.replace(/^\[playback\] \S+ \S+ /, "")); levels.push(level); } });
  try {
    const play = vi.spyOn(video, "play").mockRejectedValue(new DOMException("The request is not allowed by the user agent", "NotAllowedError"));
    player.play();
    await Promise.resolve();
    expect(lines.at(-1)).toMatch(/^play-failed el=v\d+ origin=transport name=NotAllowedError /);
    expect(levels.at(-1)).toBe("warn");
    play.mockRejectedValue(new DOMException("The play() request was interrupted by a call to pause()", "AbortError"));
    player.play();
    await Promise.resolve();
    stopAppLog();
    expect(lines.at(-1)).toMatch(/^play-interrupted el=v\d+ origin=transport name=AbortError /);
    expect(levels.filter(level => level === "warn")).toHaveLength(1);
  } finally {
    stopAppLog();
  }
});

it("steps back past a cut that is already out of the media, instead of landing on its join again", () => {
  // Two cuts are out of this media. The listen is for the first; the second is another cut of the same pass.
  player.setJoins(video, joinClock([{ start: 10, end: 70 }, { start: 80, end: 90 }], 120));
  release = player.audition(AFTER, FPS);
  video.pause();
  // ← from a moment: a seek five seconds back, then the element's own reading of where it is.
  const back = (from: number) => {
    player.seek(from, true);
    video.dispatchEvent(new Event("seeked"));
    player.seek(usePlayerStore.getState().time - 5, true);
    video.dispatchEvent(new Event("seeked"));
    return usePlayerStore.getState().time;
  };
  // A second past the cut, five back is inside it. It lands a frame before the cut, not back at 70 where it resumes.
  expect(back(71)).toBeCloseTo(10 - 1 / FPS, 6);
  expect(video.currentTime).toBeCloseTo(10 - 1 / FPS, 6);
  // And goes on back from there.
  expect(back(usePlayerStore.getState().time)).toBeCloseTo(5 - 1 / FPS, 6);
  expect(back(usePlayerStore.getState().time)).toBe(0);
  // The same at the other cut, which this listen doesn't step over itself.
  expect(back(91)).toBeCloseTo(80 - 1 / FPS, 6);
  // Five back from exactly where the footage resumes is inside the cut as well.
  expect(back(70)).toBeCloseTo(10 - 1 / FPS, 6);
  // Forward, and a scrub, still land where the footage resumes.
  player.seek(9, true);
  player.seek(14, true);
  video.dispatchEvent(new Event("seeked"));
  expect(usePlayerStore.getState().time).toBe(70);
});

it("gives a new element the speed the editor picked, so a source set on it later doesn't drop it to 1×", () => {
  usePlayerStore.setState({ rate: 1.5 });
  const next = document.createElement("video");
  document.body.append(next);
  player.attach(next);
  expect([next.playbackRate, next.defaultPlaybackRate]).toEqual([1.5, 1.5]);
  expect(usePlayerStore.getState().rate).toBe(1.5);
  player.attach(video);
  next.remove();
});

it("still plays from a point picked in a passage that ran to its end, after the passage was set up again", () => {
  release = player.previewRange({ start: 40, end: 50 }, FPS);
  reach(49);
  reach(50.02);
  expect(video.paused).toBe(true);
  // The working cut moves on under the open edit: its passage is let go and taken up again where it is, at its end.
  release();
  release = player.previewRange({ start: 40, end: 50 }, FPS, undefined, true);
  expect(video.paused).toBe(true);
  expect(usePlayerStore.getState().time).toBe(50);
  // The editor didn't pause it, so a press plays from the point they pick, as before it was set up again.
  press(44);
  expect(video.currentTime).toBe(44);
  expect(video.paused).toBe(false);
  // Paused by the editor part-way and set up again, a press only moves.
  player.pause();
  release();
  release = player.previewRange({ start: 40, end: 50 }, FPS, undefined, true);
  press(46);
  expect(video.currentTime).toBe(46);
  expect(video.paused).toBe(true);
});

/** Put up a new element on the transport, as a component that replaces the one on screen does. */
function replace(src?: string) {
  const next = document.createElement("video");
  if (src) next.setAttribute("src", src);
  document.body.append(next);
  player.attach(next);
  return next;
}

it("plays on in the element put up in place of one that was playing, from the same playhead", async () => {
  player.seek(30, true);
  player.play();
  // The working cut changes: the element that was playing comes down without a pause, and a stream goes up for it.
  const next = replace();
  expect(next.paused).toBe(true);
  await Promise.resolve();
  expect(next.paused).toBe(false);
  expect(usePlayerStore.getState().time).toBe(30);
  next.remove();
});

it("plays a file put up in place of a playing one only once it knows its length, so it doesn't start from its top", async () => {
  const ready = vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(0);
  player.seek(30, true);
  player.play();
  const next = replace("file.mp4");
  await Promise.resolve();
  expect(next.paused).toBe(true);
  ready.mockReturnValue(1);
  next.dispatchEvent(new Event("loadedmetadata"));
  expect(next.paused).toBe(false);
  next.remove();
});

it("lets go of a play that waits on a file that fails to load, so Play works once it loads", () => {
  const ready = vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(0);
  const next = replace("file.mp4");
  player.play();
  expect(usePlayerStore.getState().playing).toBe(true);
  next.dispatchEvent(new Event("error"));
  expect(usePlayerStore.getState().playing).toBe(false);
  // Retry loads the file: Play starts it, where a wait still held would have ignored the press.
  ready.mockReturnValue(1);
  player.play();
  expect(next.paused).toBe(false);
  next.remove();
});

it("plays a cut opened on a file that hasn't loaded yet from the cut, not from the file's top", () => {
  // Keep moves to the next cut: a new element goes up for the working cut and its listen starts before the file knows
  // its length. Played then, WebKit started it at 0:00 and the timeline followed it there, away from the cut.
  const ready = vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(0);
  const next = replace("file.mp4");
  player.setJoins(next, joinClock([{ start: 20, end: 25 }], 120));
  release = player.audition({ start: 30, end: 40, skips: [] }, FPS);
  expect(next.paused).toBe(true);
  expect(usePlayerStore.getState().playing).toBe(true);
  ready.mockReturnValue(1);
  next.dispatchEvent(new Event("loadedmetadata"));
  expect(next.currentTime).toBeCloseTo(25);
  expect(next.paused).toBe(false);
  next.remove();
});

it("leaves the element put up in place of a paused one paused", async () => {
  player.seek(30, true);
  const next = replace();
  await Promise.resolve();
  expect(next.paused).toBe(true);
  next.remove();
});

it("doesn't play on when nothing went up in the playing element's place, or the playhead moved meanwhile", async () => {
  player.seek(30, true);
  player.play();
  // The video closed: a later element is for something else.
  player.detach();
  await Promise.resolve();
  let next = replace();
  await Promise.resolve();
  expect(next.paused).toBe(true);
  next.remove();
  // Another project opened at its own playhead.
  player.play();
  player.detach();
  usePlayerStore.getState().setTime(0);
  next = replace();
  await Promise.resolve();
  expect(next.paused).toBe(true);
  next.remove();
});

it("leaves a handover to a pause that comes before the new element plays", async () => {
  player.seek(30, true);
  player.play();
  const next = replace();
  player.pause();
  await Promise.resolve();
  expect(next.paused).toBe(true);
  next.remove();
});

it("carries an edit's passage on playing when the element under it is replaced while it plays", async () => {
  release = player.previewRange({ start: 40, end: 50 }, FPS);
  reach(44);
  expect(video.paused).toBe(false);
  // The element comes down first, then the passage is let go, and both are taken up again on the new element.
  player.detach();
  release();
  const next = document.createElement("video");
  document.body.append(next);
  player.attach(next);
  release = player.previewRange({ start: 40, end: 50 }, FPS, undefined, true);
  expect(next.paused).toBe(false);
  expect(usePlayerStore.getState().time).toBe(44);
  await Promise.resolve();
  expect(next.paused).toBe(false);
  next.remove();
});

it("tells who listens for the editor's pause, with the clock on the frame it stopped on, and not for a pause of its own", () => {
  let paused = true;
  vi.spyOn(video, "paused", "get").mockImplementation(() => paused);
  vi.spyOn(video, "play").mockImplementation(async () => { paused = false; });
  vi.spyOn(video, "pause").mockImplementation(() => { paused = true; });
  const heard: number[] = [];
  const stop = player.onEditorPause(() => heard.push(usePlayerStore.getState().time));
  player.toggle();
  // The clock is published a few times a second: it reads 4 s while the picture is already at 4.3 s.
  reach(4);
  video.currentTime = 4.3;
  player.toggle();
  expect(heard).toEqual([4.3]);
  // The app pausing on its own is no pause of the editor's.
  player.toggle();
  player.pause();
  stop();
  player.toggle();
  player.toggle();
  expect(heard).toEqual([4.3]);
});

it("resets playback speed to 1× on editor pause while preserving speedUpRate, and keeps active speed through internal pauses", () => {
  let paused = true;
  vi.spyOn(video, "paused", "get").mockImplementation(() => paused);
  vi.spyOn(video, "play").mockImplementation(async () => { paused = false; });
  vi.spyOn(video, "pause").mockImplementation(() => { paused = true; });
  usePlayerStore.setState({ speedUpRate: 2 });

  // Setting 2× while paused stays 2× until playback actually starts and pauses.
  player.setRate(2);
  player.pause(true);
  expect([usePlayerStore.getState().rate, usePlayerStore.getState().speedUpRate]).toEqual([2, 2]);

  // Play at 2×, then pause: active speed resets to 1× and speedUpRate stays 2× for the next L press.
  player.toggle();
  expect([paused, video.playbackRate]).toEqual([false, 2]);
  player.toggle();
  expect(paused).toBe(true);
  expect([video.playbackRate, video.defaultPlaybackRate]).toEqual([1, 1]);
  expect([usePlayerStore.getState().rate, usePlayerStore.getState().speedUpRate]).toEqual([1, 2]);

  // Next Play resumes in real time (1×).
  player.toggle();
  expect([paused, video.playbackRate, usePlayerStore.getState().rate]).toEqual([false, 1, 1]);

  // Scrubbing or internal pauses keep the active speed intact.
  player.setRate(2);
  const scrub = new AbortController();
  const releaseScrub = pauseForScrub(scrub.signal);
  expect(usePlayerStore.getState().rate).toBe(2);
  releaseScrub();
  expect(usePlayerStore.getState().rate).toBe(2);
  player.pause();
  expect(usePlayerStore.getState().rate).toBe(2);
});

it("shuttles forward (1×, 2×, 4×), rewinds with muted stepping (−1×, −2×, −4×), and restores saved speed on stop", () => {
  vi.useFakeTimers();
  try {
    let paused = true;
    vi.spyOn(video, "paused", "get").mockImplementation(() => paused);
    vi.spyOn(video, "play").mockImplementation(async () => { paused = false; });
    vi.spyOn(video, "pause").mockImplementation(() => { paused = true; });
    const heard: number[] = [];
    const off = player.onEditorPause(() => heard.push(usePlayerStore.getState().time));

    player.setRate(1.25);
    player.seek(20, true);

    // L: 1× -> 2× -> 4× without overwriting the saved 1.25× preference.
    player.shuttleForward();
    expect(usePlayerStore.getState().shuttleRate).toBe(1);
    expect(video.playbackRate).toBe(1);
    expect(paused).toBe(false);
    player.shuttleForward();
    expect(usePlayerStore.getState().shuttleRate).toBe(2);
    expect(video.playbackRate).toBe(2);
    player.shuttleForward();
    expect(usePlayerStore.getState().shuttleRate).toBe(4);
    expect(video.playbackRate).toBe(4);
    expect(usePlayerStore.getState().rate).toBe(1.25);

    // K stops shuttle, restores 1.25×, and notifies editor pause listeners.
    player.shuttleStop();
    expect(paused).toBe(true);
    expect(usePlayerStore.getState().shuttleRate).toBe(0);
    expect(video.playbackRate).toBe(1.25);
    expect(heard).toHaveLength(1);

    // J steps backward at −1×, then −2×, then −4×, and stops cleanly on shuttleStop.
    const before = usePlayerStore.getState().time;
    player.shuttleReverse();
    expect(usePlayerStore.getState().shuttleRate).toBe(-1);
    expect(usePlayerStore.getState().playing).toBe(true);
    vi.advanceTimersByTime(300);
    const afterOneX = usePlayerStore.getState().time;
    expect(afterOneX).toBeLessThan(before);

    player.shuttleReverse();
    expect(usePlayerStore.getState().shuttleRate).toBe(-2);
    player.shuttleReverse();
    expect(usePlayerStore.getState().shuttleRate).toBe(-4);
    vi.advanceTimersByTime(300);
    expect(usePlayerStore.getState().time).toBeLessThan(afterOneX);

    player.shuttleStop();
    expect(usePlayerStore.getState().shuttleRate).toBe(0);
    expect(usePlayerStore.getState().playing).toBe(false);
    expect(heard).toHaveLength(2);
    off();
  } finally {
    vi.useRealTimers();
  }
});

it("gives a source put in while the shuttle runs the shuttle's speed, and the chosen speed back after it", () => {
  player.setRate(1.25);
  for (const speed of [1, 2, 4]) {
    player.shuttleForward();
    // A new source puts the speed back to the element's default, as when a raw clip moves to the fast stream above 2×.
    video.playbackRate = video.defaultPlaybackRate;
    expect([usePlayerStore.getState().shuttleRate, video.playbackRate]).toEqual([speed, speed]);
  }
  player.shuttleStop();
  expect([video.playbackRate, video.defaultPlaybackRate]).toEqual([1.25, 1.25]);
});

it("seeks to the listen's start without auto-playing when audition opens paused, then plays normally on Play", () => {
  player.seek(2, true);
  const playSpy = vi.spyOn(player, "play");
  release = player.audition(AFTER, FPS, false, true);
  expect(playSpy).not.toHaveBeenCalled();
  expect(video.paused).toBe(true);
  expect(video.currentTime).toBe(8);
  expect(usePlayerStore.getState().time).toBe(8);
  expect(player.isPlaying()).toBe(false);

  // Pressing Play later plays through the join and stops once at the listen's end.
  player.play();
  expect(video.paused).toBe(false);
  expect(player.isPlaying()).toBe(true);
  reach(9.96);
  reach(9.99);
  expect(video.currentTime).toBe(70);
  reach(72);
  reach(73.02);
  expect(video.paused).toBe(true);
  expect(usePlayerStore.getState().time).toBe(73);
});

it("reports isPlaying across the main player and a clip borrowing the playhead", () => {
  expect(player.isPlaying()).toBe(false);
  player.play();
  expect(player.isPlaying()).toBe(true);
  player.pause();
  expect(player.isPlaying()).toBe(false);

  let clipPlaying = false;
  const takeBack = player.lendPlayhead({ pause: () => { clipPlaying = false; }, playing: () => clipPlaying });
  expect(player.isPlaying()).toBe(false);
  clipPlaying = true;
  expect(player.isPlaying()).toBe(true);
  player.pause();
  expect(clipPlaying).toBe(false);
  expect(player.isPlaying()).toBe(false);
  takeBack();
});

it("leaves a press on the timeline paused once the editor paused a passage they had played on past its end", () => {
  release = player.previewRange({ start: 40, end: 50 }, FPS);
  reach(49);
  reach(50.02);
  expect(video.paused).toBe(true);
  // Space plays on from the end, then the editor pauses.
  player.toggle();
  expect(video.paused).toBe(false);
  reach(55);
  reach(56);
  player.toggle();
  expect(video.paused).toBe(true);
  // Paused by the editor, a press only moves.
  press(60);
  expect(video.currentTime).toBe(60);
  expect(video.paused).toBe(true);
});

it("steps over footage removed beyond the listen when the editor paused before its stop and played on from past its end", () => {
  release = player.audition({ ...AFTER, beyond: [{ start: 100, end: 110 }] }, FPS);
  reach(71);
  player.toggle();
  expect(video.paused).toBe(true);
  // → held past the listen's end, then Space.
  for (let t = 72; t <= 80; t++) player.seek(t, true);
  player.toggle();
  expect(video.paused).toBe(false);
  reach(99.9);
  reach(100.02);
  expect(video.currentTime).toBe(110);
  expect(video.paused).toBe(false);
});

it("steps over footage removed before a listen started from a point picked before it", () => {
  release = player.audition({ ...AFTER, from: 2, beyond: [{ start: 4, end: 6 }] }, FPS);
  expect(video.currentTime).toBe(2);
  reach(3.9);
  reach(4.02);
  expect(video.currentTime).toBe(6);
  expect(video.paused).toBe(false);
  // The listen still stops once after its join.
  reach(9.9);
  reach(9.96);
  reach(9.99);
  expect(video.currentTime).toBe(70);
  reach(72);
  reach(73.02);
  expect(video.paused).toBe(true);
  expect(usePlayerStore.getState().time).toBe(73);
});

it("still stops a playing listen at its end after the editor marks a range on the ruler", () => {
  release = player.audition(AFTER, FPS);
  reach(9.9);
  reach(9.96);
  reach(9.99);
  expect(video.currentTime).toBe(70);
  expect(video.paused).toBe(false);
  // A drag on the ruler marks a stretch to talk about; the listen plays on as it was.
  press(71, true);
  expect(video.paused).toBe(false);
  reach(72);
  reach(73.02);
  expect(video.paused).toBe(true);
  expect(usePlayerStore.getState().time).toBe(73);
});

it("keeps the forward shuttle's speed when a raw file's prepared section ends and the next carries on", () => {
  release = undefined;
  player.detach();
  let carries = true;
  player.attach(video, { prepare() {}, seek() { return true; }, continues: () => carries });
  player.seek(20, true);
  player.shuttleForward();
  player.shuttleForward();
  expect(usePlayerStore.getState().shuttleRate).toBe(2);
  expect(video.playbackRate).toBe(2);
  // An element that plays out is paused and ended at once, and says `pause` before `ended`.
  const playOut = () => {
    const paused = vi.spyOn(video, "paused", "get").mockReturnValue(true), ended = vi.spyOn(video, "ended", "get").mockReturnValue(true);
    video.dispatchEvent(new Event("pause"));
    video.dispatchEvent(new Event("ended"));
    paused.mockRestore();
    ended.mockRestore();
  };
  // The section ends: the stream carries on in the next one.
  playOut();
  expect(usePlayerStore.getState().shuttleRate).toBe(2);
  expect(video.playbackRate).toBe(2);
  expect(usePlayerStore.getState().playing).toBe(true);
  // The real end of the file stops it as before.
  carries = false;
  playOut();
  expect(usePlayerStore.getState().shuttleRate).toBe(0);
  expect(usePlayerStore.getState().playing).toBe(false);
});

it("applies a live clock shift and duration without seeking the decoder, and invokes seek resync cleanly", () => {
  player.play();
  reach(22);
  expect(usePlayerStore.getState().time).toBe(22);
  const resync = vi.fn((_t: number, commit: () => void) => { commit(); return true; });
  player.setLiveClock(video, { shift: -3, duration: 117, time: 19, onSeekResync: resync });
  expect(video.currentTime).toBe(22);
  expect(usePlayerStore.getState().time).toBe(19);
  expect(usePlayerStore.getState().duration).toBe(117);
  // Continuing playback maps media clock through liveShift.
  reach(25);
  expect(usePlayerStore.getState().time).toBe(22);
  // Seeking delegates to onSeekResync without writing the shifted target onto the outgoing video element.
  player.seek(5, true);
  expect(resync).toHaveBeenCalledWith(5, expect.any(Function));
  expect(usePlayerStore.getState().time).toBe(5);
  expect(video.currentTime).toBe(25);
  // Detaching clears liveShift and liveDuration for the next element.
  player.detach();
  const next = replace();
  Object.defineProperty(next, "duration", { value: 117, configurable: true });
  next.dispatchEvent(new Event("loadedmetadata"));
  next.currentTime = 5;
  next.dispatchEvent(new Event("timeupdate"));
  expect(usePlayerStore.getState().time).toBe(5);
  next.remove();
});
