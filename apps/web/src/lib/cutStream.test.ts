// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../stores/player";
import { joinClock } from "./joinClock";
import { openCutStream, playbackLoader } from "./cutStream";
import { api } from "./client";
import { withVideoRequest } from "./videoRequests";
import { pauseForScrub, player } from "./player";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mediaFixture() {
  vi.useFakeTimers();
  const offsets: number[] = [];
  const remove = vi.fn((_start: number, _end: number) => queueMicrotask(() => buffer.dispatchEvent(new Event("updateend"))));
  const buffer = Object.assign(new EventTarget(), {
    timestampOffset: 0, appendWindowEnd: Infinity, updating: false, remove,
    appendBuffer() {
      offsets.push(buffer.timestampOffset);
      queueMicrotask(() => buffer.dispatchEvent(new Event("updateend")));
    },
  });
  let media!: MockSource;
  class MockSource extends EventTarget {
    static isTypeSupported = () => true;
    addSourceBuffer = () => buffer;
    readyState = "open";
    duration = 0;
    endOfStream = vi.fn(() => { this.readyState = "ended"; });
    constructor() { super(); media = this; }
  }
  vi.stubGlobal("MediaSource", MockSource);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const video = document.createElement("video");
  video.muted = true;
  vi.spyOn(video, "paused", "get").mockReturnValue(false);
  vi.spyOn(video, "readyState", "get").mockReturnValue(1);
  return { video, buffer, offsets, remove, revoke, get media() { return media; } };
}

it("requests an unbuffered keyboard selection immediately and coalesces a moving pointer", async () => {
  const fixture = mediaFixture();
  vi.spyOn(fixture.video, "paused", "get").mockReturnValue(true);
  const ranges = Array.from({length: 10}, (_, i) => ({start: i * 10, end: (i + 1) * 10}));
  const load = vi.fn(async (_range: {start: number}) => new ArrayBuffer(1));
  const stream = openCutStream(fixture.video, ranges, 0, load, vi.fn());
  player.attach(fixture.video, { duration: 100, prepare() {}, seek: stream.seek, finishSeek: stream.finishSeek });
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    load.mockClear();
    player.seek(32); // Transcript clicks don't request a separate poster frame.
    expect(load.mock.calls.map(([r]) => r.start)).toEqual([30]);
    const gesture = new AbortController();
    const finish = pauseForScrub(gesture.signal);
    player.seek(12, true);
    player.seek(71, true);
    expect(load).toHaveBeenCalledTimes(1);
    gesture.abort();
    finish();
    expect(load.mock.calls.map(([r]) => r.start)).toEqual([30, 70]);
  } finally { player.detach(); stream.dispose(); }
});

it.each(["play", "pause", "seek"])("prepares an imminent missing section before starting, with %s as the last request", async action => {
  const fixture = mediaFixture();
  const { video } = fixture;
  vi.spyOn(video, "paused", "get").mockReturnValue(true);
  const play = vi.spyOn(video, "play").mockResolvedValue();
  const ranges = [0, 4, 8].map(start => ({ start, end: start + 4 }));
  let release!: (data: ArrayBuffer) => void;
  const next = new Promise<ArrayBuffer>(resolve => { release = resolve; });
  const setPriority = vi.fn();
  const load = Object.assign(async (r: { start: number }) => r.start === 4 ? next : new ArrayBuffer(1), { setPriority });
  const stream = openCutStream(video, ranges, 0, load, vi.fn());
  player.attach(video, { ...stream, duration: 12, prepare() {} });
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    player.seek(3.75);
    await vi.advanceTimersByTimeAsync(0);
    // The video itself can supply the selected frame without a separate still.
    expect(setPriority).toHaveBeenLastCalledWith(expect.any(AbortSignal), "next");
    player.play();
    expect(setPriority).toHaveBeenLastCalledWith(expect.any(AbortSignal), "playback");
    expect(player.isPlaying()).toBe(true);
    expect(play).not.toHaveBeenCalled();
    expect(stream.waitingState?.()).toMatchObject({ first: 0, last: 1 });
    if (action === "pause") player.pause();
    if (action === "seek") player.seek(9);
    release(new ArrayBuffer(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(play).toHaveBeenCalledTimes(action === "pause" ? 0 : 1);
    if (action === "play") {
      expect(fixture.offsets).toContain(4);
      expect(stream.startBuffer?.()).toBeUndefined();
    }
    if (action === "seek") expect(video.currentTime).toBe(9);
  } finally { player.detach(); stream.dispose(); }
});

it("waits only for a missing section on the actual path within one second of watching", () => {
  const fixture = mediaFixture();
  const { video } = fixture;
  const ranges = [0, 4, 8].map(start => ({ start, end: start + 4 }));
  let end: number | undefined, jump: number | undefined;
  const stream = openCutStream(video, ranges, 2.5, async () => new ArrayBuffer(1), vi.fn(), undefined, undefined,
    { end: () => end, resume: () => jump });
  try {
    expect(stream.startBuffer?.()).toBeUndefined();
    video.playbackRate = 2;
    expect(stream.startBuffer?.()).toEqual({ start: 2.5, end: 8 });
    end = 3.5;
    expect(stream.startBuffer?.()).toBeUndefined();
    end = undefined;
    jump = 9;
    expect(stream.startBuffer?.()).toBeUndefined();
    stream.seek(11.8);
    expect(stream.startBuffer?.()).toBeUndefined();
  } finally { stream.dispose(); }
});

it("uses a spare request for the next second only after release, then promotes that same request on Play", async () => {
  const fixture = mediaFixture();
  const { video } = fixture;
  const paused = vi.spyOn(video, "paused", "get").mockReturnValue(true);
  const ranges = Array.from({ length: 8 }, (_, i) => ({ start: i * 4, end: i * 4 + 4 }));
  const setPriority = vi.fn();
  const load = Object.assign(vi.fn((_range: { start: number }, _signal: AbortSignal, _priority: string) =>
    new Promise<ArrayBuffer>(() => {})), { setPriority });
  const stream = openCutStream(video, ranges, 0, load, vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    stream.seek(15.89);
    // A pause in the middle of a drag can ask for the pointed-at picture, but no extra work.
    await vi.advanceTimersByTimeAsync(100);
    const reads = () => load.mock.calls.map(([range, , priority]) => [range.start, priority]);
    expect(reads()).toEqual([[0, "playback"], [12, "playback"]]);
    stream.finishSeek();
    expect(reads().at(-1)).toEqual([16, "standby"]);
    const next = load.mock.calls.at(-1)![1];
    // Only the original target is required to land the seek.
    expect(stream.waitingState?.()).toMatchObject({ first: 3, last: 3 });
    stream.stillReady?.(15.5); // A late picture from an earlier selection is irrelevant.
    expect(setPriority).not.toHaveBeenCalledWith(next, "next");
    stream.stillReady?.(15.89);
    expect(setPriority).toHaveBeenLastCalledWith(next, "next");
    // Give priority back immediately when the pointer moves, even if it returns.
    stream.seek(15.89);
    expect(setPriority).toHaveBeenLastCalledWith(next, "standby");
    stream.stillReady?.(15.89);
    expect(setPriority).toHaveBeenLastCalledWith(next, "standby");
    stream.finishSeek();
    expect(setPriority).toHaveBeenLastCalledWith(next, "next");
    paused.mockReturnValue(false);
    video.dispatchEvent(new Event("play"));
    expect(setPriority).toHaveBeenCalledWith(next, "ahead");
    expect(load).toHaveBeenCalledTimes(3);
    stream.seek(25);
    stream.finishSeek();
    expect(next.aborted).toBe(true);
  } finally { stream.dispose(); }
});

it("prepares only the next playable section near a committed seek, respecting speed, skips and review ends", () => {
  const fixture = mediaFixture();
  const { video } = fixture;
  vi.spyOn(video, "paused", "get").mockReturnValue(true);
  video.playbackRate = 2;
  const ranges = Array.from({ length: 12 }, (_, i) => ({ start: i * 4, end: i * 4 + 4 }));
  const setPriority = vi.fn();
  const load = Object.assign(vi.fn((_range: { start: number }, _signal: AbortSignal, _priority: string) =>
    new Promise<ArrayBuffer>(() => {})), { setPriority });
  const stream = openCutStream(video, ranges, 0, load, vi.fn(), undefined, undefined, {
    end: () => 39.95, resume: (_, boundary) => boundary === 16 ? 28 : undefined,
  });
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    stream.seek(9.5);
    stream.finishSeek();
    expect(load.mock.calls.map(([range]) => range.start)).toEqual([0, 8]);
    stream.seek(14.5);
    stream.stillReady?.(14.5); // A cached frame arrives while the pointer is down.
    stream.seek(14.5);
    expect(setPriority).not.toHaveBeenCalled();
    stream.finishSeek();
    expect(load.mock.calls.map(([range]) => range.start)).toEqual([0, 8, 12, 28]);
    const [, signal, priority] = load.mock.calls.at(-1)!;
    expect(priority).toBe("standby"); // The initial request works with older engines.
    expect(setPriority).toHaveBeenLastCalledWith(signal, "next");
    stream.seek(39.9);
    stream.finishSeek();
    expect(load.mock.calls.map(([range]) => range.start)).toEqual([0, 8, 12, 28, 36]);
  } finally { stream.dispose(); }
});


it("prepares sections concurrently, appends in order, and discards stale work after a seek", async () => {
  const fixture = mediaFixture();
  const { video, offsets, remove, revoke } = fixture;
  const ranges = Array.from({ length: 180 }, (_, i) => ({ start: i * 10, end: i * 10 + 10 }));
  const bytes = new ArrayBuffer(1);
  let release!: (data: ArrayBuffer) => void;
  const load = vi.fn(async (range: { start: number }, _signal: AbortSignal) =>
    range.start === 1090 ? new Promise<ArrayBuffer>(resolve => { release = resolve; }) : bytes);
  const fail = vi.fn();
  const stream = openCutStream(video, ranges, 1078, load, fail);
  const { media } = fixture;
  media.dispatchEvent(new Event("sourceopen"));
  expect(load.mock.calls.map(([range]) => range.start)).toEqual([1070, 1080]);
  await vi.advanceTimersByTimeAsync(0);
  expect(video.currentTime).toBe(1078);
  expect(offsets).toEqual([1070, 1080]);
  expect(load.mock.calls.map(([range]) => range.start)).toEqual([1070, 1080, 1090, 1100, 1110]);
  const stale = load.mock.calls.find(([range]) => range.start === 1090)![1];

  video.currentTime = 1081;
  video.dispatchEvent(new Event("timeupdate"));
  expect(load.mock.lastCall?.[0].start).toBe(1120);
  stream.seek(1796);
  video.currentTime = 1796;
  expect(load.mock.lastCall?.[0].start).toBe(1120);
  stream.finishSeek();
  expect(load.mock.lastCall?.[0].start).toBe(1790);
  await vi.advanceTimersByTimeAsync(0);
  expect(stale.aborted).toBe(true);
  release(bytes);
  await vi.advanceTimersByTimeAsync(0);
  expect(offsets).toEqual([1070, 1080, 1790]);
  expect(remove.mock.calls.some(([start, end]) => start === 0 && end > 1789.99 && end < 1790)).toBe(true);
  expect(media.endOfStream).toHaveBeenCalledOnce();
  expect(fail).not.toHaveBeenCalled();
  stream.dispose();
  expect(revoke).toHaveBeenCalledWith("blob:preview");
});

it.each([
  { previous: 32.5, next: 92.5, arrivesFirst: "old seek", stillSeeking: false },
  { previous: 92.5, next: 32.5, arrivesFirst: "new section", stillSeeking: false },
  { previous: 32.5, next: 92.5, arrivesFirst: "old seek", stillSeeking: true },
])("autoplays the next cut when the $arrivesFirst arrives first (still seeking: $stillSeeking)", async ({ previous, next, arrivesFirst, stillSeeking }) => {
  const fixture = mediaFixture();
  const { video, offsets } = fixture;
  vi.spyOn(video, "paused", "get").mockRestore(); // Let the real transport pause and start the element.
  const readiness = vi.spyOn(video, "readyState", "get").mockReturnValue(1);
  const seeking = vi.spyOn(video, "seeking", "get").mockReturnValue(false);
  const ranges = Array.from({ length: 30 }, (_, i) => ({ start: i * 4, end: (i + 1) * 4 }));
  const section = Math.floor(next / 4) * 4;
  const bytes = new ArrayBuffer(1);
  let supply!: (bytes: ArrayBuffer) => void;
  const destination = new Promise<ArrayBuffer>(resolve => { supply = resolve; });
  const load = vi.fn(async (range: { start: number }) => range.start === section ? destination : bytes);
  const stream = openCutStream(video, ranges, previous - 0.5, load, vi.fn());
  player.attach(video, { duration: 120, prepare() {}, seek: stream.seek, finishSeek: stream.finishSeek, sourceTime: stream.sourceTime });
  let endListen: (() => void) | undefined;
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    readiness.mockReturnValue(3);
    // The outgoing cut sought its last frame. Its seeked event hasn't arrived when the editor approves it.
    player.seek(previous, true);
    seeking.mockReturnValue(true);
    video.dispatchEvent(new Event("seeking"));
    readiness.mockReturnValue(1);
    endListen = player.audition({ start: next, end: next + 7, skips: [] }, 30);
    expect(video.currentTime).toBe(next);
    expect(load).toHaveBeenCalledWith(ranges[section / 4], expect.anything(), "playback");

    if (arrivesFirst === "new section") {
      supply(bytes);
      await vi.advanceTimersByTimeAsync(0);
      expect(offsets).toContain(section);
    }
    // WebKit briefly reported the new position, then reports the previous seek's buffered frame.
    video.currentTime = previous;
    seeking.mockReturnValue(stillSeeking);
    video.dispatchEvent(new Event(stillSeeking ? "seeking" : "seeked"));
    video.dispatchEvent(new Event("timeupdate"));
    video.dispatchEvent(new Event("waiting"));
    expect(usePlayerStore.getState().time).toBe(next);
    if (arrivesFirst === "old seek") supply(bytes);
    await vi.advanceTimersByTimeAsync(0);

    expect(offsets).toEqual(expect.arrayContaining([section, section + 4]));
    expect(video.currentTime).toBe(next);
    expect(video.paused).toBe(false);
    readiness.mockReturnValue(3);
    seeking.mockReturnValue(false);
    video.currentTime = next + 1 / 30;
    video.dispatchEvent(new Event("seeked"));
    expect(video.currentTime).toBe(next + 1 / 30);
    video.dispatchEvent(new Event("playing"));
    video.currentTime = next + 1;
    video.dispatchEvent(new Event("timeupdate"));
    expect(usePlayerStore.getState().time).toBe(next + 1);
  } finally {
    endListen?.();
    player.detach();
    stream.dispose();
  }
});

it("keeps buffered sections until a seek across a cut lands, even when the next section arrives late", async () => {
  const fixture = mediaFixture();
  const { video, offsets, remove } = fixture;
  const ranges = Array.from({ length: 10 }, (_, i) => ({ start: i * 4, end: (i + 1) * 4 }));
  const bytes = new ArrayBuffer(1);
  let supplyTail!: (bytes: ArrayBuffer) => void;
  const tail = new Promise<ArrayBuffer>(resolve => { supplyTail = resolve; });
  const stream = openCutStream(video, ranges, 2, async range => range.start === 16 ? tail : bytes, vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    expect(offsets).toEqual([0, 4, 8, 12]);

    // The join rounds to the end of a buffered section. The decoder still needs the next section to land there.
    const join = 16 - 1e-12;
    stream.seek(join);
    video.currentTime = join;
    const seeking = vi.spyOn(video, "seeking", "get").mockReturnValue(true);
    stream.finishSeek();
    video.dispatchEvent(new Event("waiting"));
    supplyTail(bytes);
    await vi.advanceTimersByTimeAsync(0);
    expect(offsets).toContain(16);
    expect(remove).not.toHaveBeenCalled();

    seeking.mockReturnValue(false);
    video.dispatchEvent(new Event("seeked"));
    await vi.advanceTimersByTimeAsync(0);
    // WebKit can timestamp the retained section's opening keyframe just before the declared seam.
    // Remove everything before the retained window in one sweep without touching that keyframe.
    expect(remove.mock.calls).toHaveLength(1);
    const [start, end] = remove.mock.calls[0]!;
    expect(start).toBe(0);
    expect(end).toBeGreaterThan(8 - 1 / 30);
    expect(end).toBeLessThan(8 - 0.0001);
  } finally { stream.dispose(); }
});

it("keeps the preceding fragment's tail when scrubbing back and evicting an upcoming fragment", async () => {
  const fixture = mediaFixture();
  const { video, remove, offsets } = fixture;
  const ranges = Array.from({ length: 12 }, (_, i) => ({ start: i * 4, end: (i + 1) * 4 }));
  const load = vi.fn(async () => new ArrayBuffer(1));
  const stream = openCutStream(video, ranges, 6, load, vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    expect(offsets).toEqual([4, 8, 12, 16, 20]);

    // Moving back one section evicts the last lookahead fragment. At the exact seam WebKit
    // also discarded 216 ms from the preceding fragment, even after we reappended its neighbor.
    stream.seek(2);
    video.currentTime = 2;
    stream.finishSeek();
    await vi.advanceTimersByTimeAsync(0);
    expect(remove.mock.calls).toHaveLength(1);
    const [from, to] = remove.mock.calls[0]!;
    expect(from).toBeGreaterThan(20);
    expect(from).toBeLessThan(20 + 1 / 30);
    expect(to).toBe(48);

    video.currentTime = 6;
    video.dispatchEvent(new Event("timeupdate"));
    await vi.advanceTimersByTimeAsync(0);
    expect(offsets).toEqual([4, 8, 12, 16, 20, 0, 20]);
    expect(load).toHaveBeenCalledTimes(6);
  } finally { stream.dispose(); }
});

it.each([false, true])("retries the section needed to land a fractional seek, then reports a persistent failure (%s)", async persistent => {
  const fixture = mediaFixture();
  const { video, offsets } = fixture;
  const ranges = Array.from({ length: 8 }, (_, i) => ({ start: i * 4, end: (i + 1) * 4 }));
  let attempts = 0;
  let reject!: (error: Error) => void;
  const error = new Error("Section unavailable");
  const fail = vi.fn();
  const stream = openCutStream(video, ranges, 2, async range => {
    if (range.start === 16) {
      if (++attempts === 1) return new Promise<ArrayBuffer>((_, no) => { reject = no; });
      if (persistent) throw error;
    }
    return new ArrayBuffer(1);
  }, fail);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    const join = 16 - 1e-10;
    stream.seek(join);
    video.currentTime = join;
    vi.spyOn(video, "seeking", "get").mockReturnValue(true);
    stream.finishSeek();
    reject(error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempts).toBe(2);
    if (persistent) {
      expect(fail.mock.calls).toEqual([[error]]);
    } else {
      expect(offsets).toContain(16);
      expect(fail).not.toHaveBeenCalled();
    }
  } finally { stream.dispose(); }
});

it("streams only the canonical sections intersecting the review and keeps its loop start buffered", async () => {
  const fixture = mediaFixture();
  const { video, buffer, offsets } = fixture;
  const ranges = Array.from({ length: 12 }, (_, i) => ({ start: i * 10, end: i * 10 + 10 }));
  const loop = { start: 32.5, end: 74.25 };
  const load = vi.fn(async () => new ArrayBuffer(1));
  const fail = vi.fn();
  const stream = openCutStream(video, ranges, loop.start, load, fail, loop);
  fixture.media.dispatchEvent(new Event("sourceopen"));
  await vi.advanceTimersByTimeAsync(0);
  expect(video.currentTime).toBe(loop.start);
  expect(buffer.appendWindowEnd).toBe(loop.end);
  expect(offsets).toEqual([30, 40, 50]);
  for (const time of [41, 51, 61, 71]) {
    video.currentTime = time;
    video.dispatchEvent(new Event("timeupdate"));
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(offsets).toEqual([30, 40, 50, 60, 70]);
  expect(buffer.remove.mock.calls.map(([start]) => start)).not.toContain(30);
  expect(fixture.media.endOfStream).toHaveBeenCalledOnce();
  expect(fail).not.toHaveBeenCalled();
  stream.dispose();
});

it.each(["joined", "current"])("buffers the whole %s cut preview before starting and lets the editor cancel a cold replay", async mode => {
  const fixture = mediaFixture();
  const { video } = fixture;
  vi.spyOn(video, "paused", "get").mockRestore();
  const ranges = Array.from({ length: 5 }, (_, i) => ({ start: i * 4, end: (i + 1) * 4 }));
  let supply!: (data: ArrayBuffer) => void;
  const late = new Promise<ArrayBuffer>(resolve => { supply = resolve; });
  const stream = openCutStream(video, ranges, 2, async range => range.start === 4 ? late : new ArrayBuffer(1), vi.fn());
  player.attach(video, { duration: 20, prepare() {}, seek: stream.seek, finishSeek: stream.finishSeek, bufferThrough: stream.bufferThrough });
  if (mode === "joined") player.setJoins(video, joinClock([{ start: 4, end: 7 }], 23));
  const play = vi.spyOn(video, "play");
  const release = player.audition(mode === "joined"
    ? { start: 2, end: 10, skips: [{ start: 4, end: 7, removed: true }] }
    : { start: 2, end: 7, skips: [], bufferBeforePlay: true }, 30);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(fixture.offsets).toEqual([0]);
    // A pause event from the previous listen can arrive after this replay asked for its media.
    video.dispatchEvent(new Event("pause"));
    expect(play).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().playing).toBe(true);
    player.toggle();
    supply(new ArrayBuffer(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(play).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().playing).toBe(false);
    player.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.offsets.slice(0, 2)).toEqual([0, 4]);
    expect(play).toHaveBeenCalledOnce();
  } finally {
    release();
    player.detach();
    stream.dispose();
  }
});

it.each([41, 44.2])("limits standby reads to the lead-in through %s, then restores normal lookahead", async target => {
  const fixture = mediaFixture();
  const { video } = fixture;
  const ranges = Array.from({ length: 30 }, (_, i) => ({ start: i * 4, end: i * 4 + 4 }));
  const load = vi.fn(async (_range: { start: number }) => new ArrayBuffer(1));
  let parked: number | undefined = target;
  const stream = openCutStream(video, ranges, target - 0.45, load, vi.fn(), undefined, () => parked);
  fixture.media.dispatchEvent(new Event("sourceopen"));
  await vi.advanceTimersByTimeAsync(0);
  const starts = () => load.mock.calls.map(([range]) => range.start);
  const needed = target < 44 ? [40] : [40, 44];
  expect(starts()).toEqual(needed);
  video.currentTime = target;
  vi.spyOn(video, "paused", "get").mockReturnValue(true);
  video.dispatchEvent(new Event("timeupdate"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(starts()).toEqual(needed);
  parked = undefined;
  vi.spyOn(video, "paused", "get").mockReturnValue(false);
  video.dispatchEvent(new Event("play"));
  await vi.advanceTimersByTimeAsync(0);
  expect(starts()).toEqual([...needed, ...[1, 2, 3, 4].map(i => needed.at(-1)! + i * 4)]);
  stream.dispose();
});

it("appends the next sections while paused and keeps earlier neighbors compressed until needed", async () => {
  const fixture = mediaFixture();
  const { video, offsets } = fixture;
  vi.spyOn(video, "paused", "get").mockReturnValue(true);
  const ranges = Array.from({ length: 20 }, (_, i) => ({ start: i * 10, end: (i + 1) * 10 }));
  const load = vi.fn(async (_range: { start: number }) => new ArrayBuffer(1));
  const stream = openCutStream(video, ranges, 2, load, vi.fn());
  fixture.media.dispatchEvent(new Event("sourceopen"));
  await vi.advanceTimersByTimeAsync(400);
  expect(offsets).toEqual([0]);
  const jump = async (time: number, wait: number) => {
    stream.seek(time);
    video.currentTime = time;
    await vi.advanceTimersByTimeAsync(wait);
  };
  await jump(72, 75);
  await vi.advanceTimersByTimeAsync(1000);
  // Paused, the next three sections come in so Play starts warm.
  expect(offsets).toEqual([0, 70, 80, 90, 100]);
  await jump(2, 0);
  await jump(82, 0);
  expect(offsets).toEqual([0, 70, 80, 90, 100, 0, 80]);
  expect(load.mock.calls.map(([range]) => range.start)).toEqual([0, 70, 80, 90, 100, 60, 50]);
  stream.dispose();
  await vi.advanceTimersByTimeAsync(1000);
  expect(load).toHaveBeenCalledTimes(7);
});

it("serves four successive backward clicks from spare work without another request at any click", async () => {
  const fixture = mediaFixture();
  const { video, offsets } = fixture;
  vi.spyOn(video, "readyState", "get").mockReturnValue(4);
  // A real review ended at 453.48. The editor then worked backward from
  // 444.09 to 436.06, just across a different section boundary each time.
  const edges = [424, 428, 432.165, 436.169, 438.571, 441.808, 445.812, 450.45, 455.521, 458.324];
  const ranges = edges.slice(1).map((end, i) => ({ start: edges[i]!, end }));
  const reads: [number, string][] = [];
  let end: number | undefined = 453.52;
  const stream = openCutStream(video, ranges, 448.483, async (range, _, priority) => {
    reads.push([range.start, priority]);
    return new ArrayBuffer(1);
  }, vi.fn(), undefined, undefined, { end: () => end });
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(500);
    expect(offsets).toEqual([445.812, 450.45]);
    expect(reads.slice(2)).toEqual([[441.808, "standby"], [438.571, "standby"]]);
    video.currentTime = 453.483;
    video.dispatchEvent(new Event("timeupdate"));
    vi.spyOn(video, "paused", "get").mockReturnValue(true);
    end = undefined;
    for (const [at, section] of [[444.086, 441.808], [440.425, 438.571], [438.017, 436.169], [436.06, 432.165]] as const) {
      const count = reads.length;
      stream.seek(at);
      video.currentTime = at;
      stream.finishSeek();
      await vi.advanceTimersByTimeAsync(0);
      expect(offsets.at(-1)).toBe(section);
      expect(reads).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(new Set(reads.map(([start]) => start)).size).toBe(reads.length);
  } finally { stream.dispose(); }
});

it("promotes an unfinished earlier neighbor on a click without cancelling and restarting it", async () => {
  const fixture = mediaFixture();
  const { video } = fixture;
  vi.spyOn(video, "paused", "get").mockReturnValue(true);
  const setPriority = vi.fn();
  const load = Object.assign(vi.fn(async (range: { start: number }, _signal: AbortSignal) =>
    range.start === 4 ? new Promise<ArrayBuffer>(() => {}) : new ArrayBuffer(1)), { setPriority });
  const ranges = Array.from({ length: 6 }, (_, i) => ({ start: i * 4, end: i * 4 + 4 }));
  const stream = openCutStream(video, ranges, 9, load, vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(500);
    const signal = load.mock.calls.find(([r]) => r.start === 4)![1];
    stream.seek(6);
    video.currentTime = 6;
    stream.finishSeek();
    expect(signal.aborted).toBe(false);
    expect(setPriority).toHaveBeenCalledExactlyOnceWith(signal, "playback");
    expect(load.mock.calls.filter(([r]) => r.start === 4)).toHaveLength(1);
  } finally { stream.dispose(); }
});

it("evicts old fragments by total bytes and retries failed idle work on demand", async () => {
  const fixture = mediaFixture();
  const { video } = fixture;
  vi.spyOn(video, "paused", "get").mockReturnValue(true);
  const ranges = Array.from({ length: 20 }, (_, i) => ({ start: i * 10, end: (i + 1) * 10 }));
  const bytes = new ArrayBuffer(12 * 1024 * 1024);
  const load = vi.fn(async (range: { start: number }) => {
    if (range.start === 10 && load.mock.calls.length === 2) throw new Error("Unavailable");
    return bytes;
  });
  const fail = vi.fn();
  const stream = openCutStream(video, ranges, 0, load, fail);
  fixture.media.dispatchEvent(new Event("sourceopen"));
  await vi.advanceTimersByTimeAsync(1000);
  for (const time of [12, 52, 2]) {
    stream.seek(time);
    video.currentTime = time;
    await vi.advanceTimersByTimeAsync(75);
  }
  // Paused at the start, the three sections after it come in (the second fails and is asked for again when needed).
  expect(load.mock.calls.map(([range]) => range.start)).toEqual([0, 10, 20, 30, 10, 50, 0]);
  expect(fail).not.toHaveBeenCalled();
  stream.dispose();
});

it("says the video is empty when there is nothing to play", () => {
  expect(() => openCutStream(document.createElement("video"), [], 0, async () => new ArrayBuffer(0), () => {})).toThrow("This video is empty.");
});

it.each(["cold", "prepared", "legacy", "1.5x"])("counts the second render if it arrives first, then plays after both appends (%s)", async mode => {
  const fixture = mediaFixture();
  const { video, buffer, offsets } = fixture;
  vi.spyOn(video, "paused", "get").mockReturnValue(true);
  const play = vi.spyOn(video, "play").mockResolvedValue();
  // At 1:16.529 only two frames remain before the next section. The next
  // section was already cached on the second attempt in the report.
  const start = 76.529;
  const ranges = [{ start: 2213 / 30, end: 76.6 }, { start: 76.6, end: 80.1 }];
  const release: ((bytes: ArrayBuffer) => void)[] = [];
  const windows = mode === "cold";
  const load = Object.assign(vi.fn((_range: { start: number }) => new Promise<ArrayBuffer>(resolve => release.push(resolve))),
    { windowFps: mode === "legacy" ? undefined : 30 });
  const stream = openCutStream(video, ranges, start, load, vi.fn());
  const progress: number[][] = [];
  vi.spyOn(buffer, "appendBuffer").mockImplementation(() => { offsets.push(buffer.timestampOffset); });
  player.attach(video, { ...stream, prepare() {}, startBuffer: () => stream.startBuffer?.(mode === "prepared" ? ranges[0] : undefined),
    bufferThrough: (from, to, signal) =>
      stream.bufferThrough(from, to, signal, (done, total) => progress.push([done, total])) });
  try {
    if (mode === "1.5x") video.playbackRate = 1.5;
    player.play();
    fixture.media.dispatchEvent(new Event("sourceopen"));
    release[1]!(new ArrayBuffer(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(progress).toEqual([[0, 2], [1, 2]]);
    expect(offsets).toEqual([]);
    expect(load.mock.calls.map(([range]) => range)).toEqual(windows ? [
      { start: 76.1, end: 76.6, window: true }, { start: 76.6, end: 77.6, window: true },
    ] : ranges);
    release[0]!(new ArrayBuffer(2));
    await vi.advanceTimersByTimeAsync(0);
    buffer.dispatchEvent(new Event("updateend"));
    await vi.advanceTimersByTimeAsync(0);
    expect(play).not.toHaveBeenCalled();
    expect(offsets).toEqual([windows ? 76.1 : ranges[0]!.start, 76.6]);
    buffer.dispatchEvent(new Event("updateend"));
    await vi.advanceTimersByTimeAsync(0);
    expect(progress).toEqual([[0, 2], [1, 2], [2, 2]]);
    expect(play).toHaveBeenCalledOnce();
    expect(video.currentTime).toBe(start);
  } finally { player.detach(); stream.dispose(); }
});

it("reports preroll section progress as sections append", async () => {
  const fixture = mediaFixture();
  const { video } = fixture;
  const ranges = Array.from({ length: 4 }, (_, i) => ({ start: i * 4, end: (i + 1) * 4 }));
  const resolvers = new Map<number, (bytes: ArrayBuffer) => void>();
  const stream = openCutStream(video, ranges, 1, range => new Promise<ArrayBuffer>(resolve => {
    resolvers.set(range.start, resolve);
  }), vi.fn());
  const progress: [number, number][] = [];
  const abort = new AbortController();
  const waiting = stream.bufferThrough(1, 7, abort.signal, (done, total) => progress.push([done, total]));
  try {
    expect(progress).toEqual([[0, 2]]);
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    expect(progress).toEqual([[0, 2]]);
    resolvers.get(0)!(new ArrayBuffer(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(progress).toEqual([[0, 2], [1, 2]]);
    resolvers.get(4)!(new ArrayBuffer(1));
    await vi.advanceTimersByTimeAsync(0);
    await waiting;
    expect(progress).toEqual([[0, 2], [1, 2], [2, 2]]);
  } finally {
    abort.abort();
    stream.dispose();
  }
});

it("cancels an earlier preroll when a newer bufferThrough starts, and ignores the earlier abort", async () => {
  const fixture = mediaFixture();
  const { video } = fixture;
  const ranges = Array.from({ length: 4 }, (_, i) => ({ start: i * 4, end: (i + 1) * 4 }));
  const resolvers = new Map<number, (bytes: ArrayBuffer) => void>();
  const stream = openCutStream(video, ranges, 1, range => new Promise<ArrayBuffer>(resolve => {
    resolvers.set(range.start, resolve);
  }), vi.fn());
  const firstAbort = new AbortController();
  const secondAbort = new AbortController();
  const first = stream.bufferThrough(0, 7, firstAbort.signal);
  const progress: [number, number][] = [];
  const second = stream.bufferThrough(8, 15, secondAbort.signal, (done, total) => progress.push([done, total]));
  second.catch(() => {});
  try {
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    // Aborting the old signal after replacement must not clear the active second preroll.
    firstAbort.abort();
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    stream.seek(8);
    video.currentTime = 8;
    stream.finishSeek();
    await vi.advanceTimersByTimeAsync(0);
    resolvers.get(8)!(new ArrayBuffer(1));
    await vi.advanceTimersByTimeAsync(0);
    resolvers.get(12)!(new ArrayBuffer(1));
    await vi.advanceTimersByTimeAsync(0);
    await second;
    expect(progress.at(-1)).toEqual([2, 2]);
  } finally {
    secondAbort.abort();
    stream.dispose();
  }
});

it("sweeps prior seam margins during continuous forward playback so orphaned slivers never accumulate", async () => {
  const fixture = mediaFixture();
  const { video, buffer } = fixture;
  // Track the simulated SourceBuffer ranges across appends and removes.
  let intervals: [number, number][] = [];
  const merge = (list: [number, number][]) => {
    const sorted = [...list].filter(([a, b]) => b > a + 1e-9).sort((a, b) => a[0] - b[0]);
    const out: [number, number][] = [];
    for (const [a, b] of sorted) {
      const last = out.at(-1);
      if (last && a <= last[1] + 1e-9) last[1] = Math.max(last[1], b);
      else out.push([a, b]);
    }
    return out;
  };
  const ranges = Array.from({ length: 16 }, (_, i) => ({ start: i * 4, end: (i + 1) * 4 }));
  buffer.appendBuffer = () => {
    const start = buffer.timestampOffset;
    const match = ranges.find(r => r.start === start);
    if (match) intervals = merge([...intervals, [match.start, match.end]]);
    queueMicrotask(() => buffer.dispatchEvent(new Event("updateend")));
  };
  buffer.remove.mockImplementation((from: number, to: number) => {
    const next: [number, number][] = [];
    for (const [a, b] of intervals) {
      if (to <= a || from >= b) next.push([a, b]);
      else {
        if (a < from) next.push([a, from]);
        if (to < b) next.push([to, b]);
      }
    }
    intervals = merge(next);
    queueMicrotask(() => buffer.dispatchEvent(new Event("updateend")));
  });

  const stream = openCutStream(video, ranges, 0.5, async () => new ArrayBuffer(1), vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 1; i < 14; i++) {
      video.currentTime = i * 4 + 0.5;
      video.dispatchEvent(new Event("timeupdate"));
      await vi.advanceTimersByTimeAsync(0);
      // Every earlier seam sliver must be swept clean, leaving one contiguous window around the playhead.
      expect(intervals).toHaveLength(1);
    }
    expect(intervals[0]![0]).toBeGreaterThan(47.99);
    expect(intervals[0]![0]).toBeLessThan(48);
  } finally {
    stream.dispose();
  }
});

it("keeps rendering ahead when the second section beats the playhead, with only two requests in flight", async () => {
  const fixture = mediaFixture();
  const ranges = Array.from({ length: 8 }, (_, i) => ({ start: i * 4, end: i * 4 + 4 }));
  const pending = new Map<number, () => void>();
  const stream = openCutStream(fixture.video, ranges, 2, range => new Promise(resolve => {
    pending.set(range.start, () => {
      pending.delete(range.start);
      resolve(new ArrayBuffer(1));
    });
  }), vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    expect([...pending.keys()]).toEqual([0, 4]);
    pending.get(4)!();
    await vi.advanceTimersByTimeAsync(0);
    expect([...pending.keys()]).toEqual([0, 8]);
    expect(fixture.offsets).toEqual([]);
    pending.get(0)!();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.offsets).toEqual([0, 4]);
    expect([...pending.keys()]).toEqual([8, 12]);
  } finally { stream.dispose(); }
});

it("keeps neighboring renders through a nearby seek but frees a slot for a missing earlier section", async () => {
  const fixture = mediaFixture();
  const ranges = Array.from({ length: 8 }, (_, i) => ({ start: i * 4, end: i * 4 + 4 }));
  const load = vi.fn((_range: { start: number }, _signal: AbortSignal) => new Promise<ArrayBuffer>(() => {}));
  const stream = openCutStream(fixture.video, ranges, 5, load, vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    const starts = () => load.mock.calls.map(([range]) => range.start);
    stream.seek(26); // The pointer crosses a distant section and returns before settling.
    stream.seek(7);
    stream.finishSeek();
    expect(starts()).toEqual([4, 8]);
    expect(load.mock.calls.every(([, signal]) => !signal.aborted)).toBe(true);
    stream.seek(1);
    stream.finishSeek();
    expect(starts()).toEqual([4, 8, 0]);
    expect(load.mock.calls.map(([, signal]) => signal.aborted)).toEqual([false, true, false]);
  } finally { stream.dispose(); }
});

it("frees a slot when the next review jump changes while both old sections are still loading", async () => {
  const fixture = mediaFixture();
  const { video } = fixture;
  vi.spyOn(video, "readyState", "get").mockReturnValue(4);
  const ranges = Array.from({ length: 14 }, (_, i) => ({ start: i * 4, end: i * 4 + 4 }));
  const load = vi.fn(async (r: { start: number }, _signal: AbortSignal, _priority: string) =>
    r.start === 0 ? new ArrayBuffer(1) : new Promise<ArrayBuffer>(() => {}));
  let resume = 20;
  const stream = openCutStream(video, ranges, 1, load, vi.fn(), undefined, undefined,
    { end: () => 55, resume: (_, boundary) => boundary === 4 ? resume : undefined });
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    expect(load.mock.calls.map(([r]) => r.start)).toEqual([0, 20, 24]);
    resume = 40;
    video.currentTime = 3.5;
    video.dispatchEvent(new Event("timeupdate"));
    expect(load.mock.calls[1]![1].aborted).toBe(true);
    expect(load.mock.lastCall).toEqual([ranges[10], expect.anything(), "playback"]);
  } finally { stream.dispose(); }
});

it.each(["joined", "passage"])("limits foreground lookahead to the %s review, then resumes it on a scrub", async mode => {
  const fixture = mediaFixture();
  const { video } = fixture;
  vi.spyOn(video, "paused", "get").mockRestore();
  const ranges = Array.from({ length: 12 }, (_, i) => ({ start: i * 4, end: i * 4 + 4 }));
  const load = vi.fn(async (range: { start: number }) => new ArrayBuffer(1));
  const starts = () => load.mock.calls.map(([range]) => range.start);
  const stream = openCutStream(video, ranges, 2, load, vi.fn(), undefined, undefined, {
    end: () => player.reviewBufferEnd(video), resume: (from, boundary) => player.reviewResume(video, from, boundary),
  });
  player.attach(video, { duration: 48, prepare() {}, seek: stream.seek, finishSeek: stream.finishSeek, bufferThrough: stream.bufferThrough });
  if (mode === "joined") player.setJoins(video, joinClock([{ start: 4, end: 14 }], 58));
  const release = mode === "joined" ? player.audition({ start: 2, end: 17, skips: [{ start: 4, end: 14, removed: true }] }, 30)
    : player.previewRange({ start: 2, end: 8 }, 30);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(1000);
    // The join ends at 7 on the media clock. The passage stops on the first frame of the next fragment.
    expect(starts()).toEqual(mode === "joined" ? [0, 4] : [0, 4, 8]);
    const gesture = new AbortController();
    const finish = pauseForScrub(gesture.signal);
    player.seek(2, true);
    gesture.abort();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(starts()).toEqual([0, 4, 8, 12, 16]);
  } finally { release(); player.detach(); stream.dispose(); }
});

it("reorders one outstanding request as the decoder becomes visible, pauses and catches up, without reloading it", async () => {
  const fixture = mediaFixture();
  const { video } = fixture;
  let parked: number | undefined = 2;
  let paused = false;
  vi.spyOn(video, "paused", "get").mockImplementation(() => paused);
  vi.spyOn(video, "readyState", "get").mockReturnValue(3);
  vi.spyOn(api, "fileUrl").mockImplementation(path => "https://scarlet.invalid/api" + path);
  const calls: { url: URL; body: Record<string, unknown> }[] = [];
  const release: (() => void)[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: URL | string, init: RequestInit) => {
    const url = new URL(input);
    calls.push({ url, body: JSON.parse(String(init.body)) });
    if (url.pathname.endsWith("/priority")) return new Response(null, { status: 204 });
    await new Promise<void>(done => release.push(done));
    return new Response(new Uint8Array([1]));
  }));
  const ranges = [{ start: 0, end: 4 }, { start: 4, end: 8 }];
  const stream = openCutStream(video, ranges, 2, playbackLoader("project", "cut"), vi.fn(), undefined, () => parked);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    expect(calls[0]!.url.searchParams.get("priority")).toBe("standby");
    const first = calls[0]!.url.searchParams.get("ticket");
    parked = undefined;
    video.dispatchEvent(new Event("play"));
    expect(calls[1]!.body).toEqual({ ticket: first, priority: "playback", revision: 1 });
    expect(calls[2]!.url.searchParams.get("priority")).toBe("ahead");
    const next = calls[2]!.url.searchParams.get("ticket");
    expect(next).not.toBe(first);
    expect(calls[2]!.url.searchParams.get("stream")).toBe(calls[0]!.url.searchParams.get("stream"));
    release[0]!();
    await vi.advanceTimersByTimeAsync(0);
    paused = true;
    video.dispatchEvent(new Event("pause"));
    paused = false;
    video.dispatchEvent(new Event("play"));
    video.dispatchEvent(new Event("timeupdate"));
    stream.seek(5);
    video.currentTime = 5;
    stream.finishSeek();
    expect(calls.slice(3).map(c => c.body)).toEqual([
      { ticket: next, priority: "standby", revision: 1 },
      { ticket: next, priority: "ahead", revision: 2 },
      { ticket: next, priority: "playback", revision: 3 },
    ]);
    expect(calls.filter(c => c.url.pathname.endsWith("/renders"))).toHaveLength(2);
    release[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.offsets).toEqual([0, 4]);
  } finally { for (const done of release) done(); stream.dispose(); }
});

it.each(["shortened", "removed", "passage"])("prepares the actual landing of a %s skip and can still scrub the middle", async mode => {
  const fixture = mediaFixture();
  const { video, offsets } = fixture;
  vi.spyOn(video, "paused", "get").mockRestore();
  const ranges = Array.from({ length: 25 }, (_, i) => ({ start: i * 4, end: i * 4 + 4 }));
  const starts: number[] = [];
  const stream = openCutStream(video, ranges, 8, async range => {
    starts.push(range.start);
    return new ArrayBuffer(1);
  }, vi.fn(), undefined, undefined, {
    end: () => player.reviewBufferEnd(video), resume: (from, boundary) => player.reviewResume(video, from, boundary),
  });
  player.attach(video, { duration: 100, prepare() {}, seek: stream.seek, finishSeek: stream.finishSeek, sourceTime: stream.sourceTime });
  const skip = { start: 13, end: 67, removed: mode === "removed" };
  const range = { start: 8, end: 71 };
  const release = mode === "passage" ? player.previewRange(range, 30, undefined, false, false, [skip])
    : player.audition({ ...range, skips: [skip] }, 30);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    // Both sides are already appended when playback reaches the jump. Nothing
    // within the omitted 54 seconds occupies either foreground worker.
    expect(starts).toEqual([8, 12, 64, 68]);
    expect(offsets).toEqual(starts);
    video.currentTime = 12.95;
    video.dispatchEvent(new Event("timeupdate"));
    video.currentTime = 13.01;
    video.dispatchEvent(new Event("timeupdate"));
    await vi.advanceTimersByTimeAsync(0);
    expect(video.currentTime).toBe(67);
    expect(starts).toEqual([8, 12, 64, 68]);
    if (mode === "shortened") {
      const gesture = new AbortController();
      const finish = pauseForScrub(gesture.signal);
      player.seek(33, true);
      gesture.abort();
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(starts.slice(4, 6)).toEqual([32, 36]);
    }
  } finally { release(); player.detach(); stream.dispose(); }
});

it("gives a stalled seam priority even when the clock is still on the previous frame", async () => {
  const fixture = mediaFixture();
  const { video } = fixture;
  const state = vi.spyOn(video, "readyState", "get").mockReturnValue(3);
  const setPriority = vi.fn();
  const load = Object.assign(vi.fn(async (range: { start: number }, _signal: AbortSignal) =>
    range.start ? new Promise<ArrayBuffer>(() => {}) : new ArrayBuffer(1)), { setPriority });
  const stream = openCutStream(video, [{ start: 0, end: 4 }, { start: 4, end: 8 }], 1, load, vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    expect(setPriority).not.toHaveBeenCalled();
    video.currentTime = 3.98;
    state.mockReturnValue(2);
    video.dispatchEvent(new Event("waiting"));
    expect(setPriority).toHaveBeenCalledExactlyOnceWith(load.mock.calls[1]![1], "playback");
    expect(load).toHaveBeenCalledTimes(2);
  } finally { stream.dispose(); }
});

it.each([20, 150])("plays the section that is in before it stops for a missing neighbor, refused after %s ms", async refusedAfter => {
  const fixture = mediaFixture();
  const { video, buffer, offsets } = fixture;
  Object.defineProperty(buffer, "buffered", { get: () => ({ length: offsets.length, start: (i: number) => offsets[i]!, end: (i: number) => offsets[i]! + 4 }) });
  // Chrome takes a moment to say it can play a section it already holds whole.
  const state = vi.spyOn(video, "readyState", "get").mockReturnValue(1);
  const fail = vi.fn();
  const stream = openCutStream(video, [{ start: 0, end: 4 }, { start: 4, end: 8 }], 0, async range => {
    if (!range.start) return new ArrayBuffer(1);
    await new Promise(resolve => setTimeout(resolve, refusedAfter));
    throw new Error("missing");
  }, fail);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(refusedAfter * 2 + 1);
    expect(fail).not.toHaveBeenCalled();
    state.mockReturnValue(4);
    for (const at of [1, 2, 3.2]) {
      expect(fail).not.toHaveBeenCalled();
      video.currentTime = at;
      video.dispatchEvent(new Event("timeupdate"));
      await vi.advanceTimersByTimeAsync(refusedAfter + 1);
    }
    expect(fail).toHaveBeenCalledTimes(1);
  } finally { stream.dispose(); }
});

it("accounts for playback speed and retries a failed neighbor before the clock runs out", async () => {
  const fixture = mediaFixture();
  const { video } = fixture;
  vi.spyOn(video, "readyState", "get").mockReturnValue(4);
  const attempts: string[] = [];
  const fail = vi.fn();
  const stream = openCutStream(video, [{ start: 0, end: 4 }, { start: 4, end: 8 }], 2.4, async (range, _, priority) => {
    if (range.start) {
      attempts.push(priority);
      throw new Error("missing");
    }
    return new ArrayBuffer(1);
  }, fail);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toEqual(["ahead"]);
    video.playbackRate = 2;
    video.dispatchEvent(new Event("ratechange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toEqual(["ahead", "playback"]);
    expect(fail).toHaveBeenCalledTimes(1);
  } finally { stream.dispose(); }
});

function movieBox(type: string, payload: number) {
  return Uint8Array.of(0, 0, 0, 9, ...[...type].map(c => c.charCodeAt(0)), payload);
}

it("lands on a complete movie fragment before the section finishes and never appends it twice", async () => {
  const fixture = mediaFixture();
  const { video, buffer } = fixture;
  vi.spyOn(video, "paused", "get").mockReturnValue(true);
  vi.spyOn(api, "fileUrl").mockImplementation(path => "https://scarlet.invalid/api" + path);
  const appended: number[][] = [];
  vi.spyOn(buffer, "appendBuffer").mockImplementation((...args: unknown[]) => {
    appended.push([...new Uint8Array(args[0] as ArrayBuffer)]);
    queueMicrotask(() => buffer.dispatchEvent(new Event("updateend")));
  });
  let write!: ReadableStreamDefaultController<Uint8Array>;
  const fetch = vi.fn(async (input: string | URL) => {
    expect(new URL(input).searchParams.get("progressive")).toBe("1");
    return new Response(new ReadableStream({ start(c) { write = c; } }), { headers: { "X-Scarlet-Progressive": "1" } });
  });
  vi.stubGlobal("fetch", fetch);
  const fail = vi.fn();
  const session = openCutStream(video, [{ start: 4, end: 8 }], 4.1, playbackLoader("project", "cut"), fail);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    const first = Uint8Array.of(...movieBox("ftyp", 0), ...movieBox("moof", 1), ...movieBox("mdat", 2));
    const tail = Uint8Array.of(...movieBox("moof", 3), ...movieBox("mdat", 4));
    write.enqueue(first.slice(0, -1));
    await vi.advanceTimersByTimeAsync(0);
    expect(appended).toEqual([]);
    write.enqueue(Uint8Array.of(first.at(-1)!, ...tail.slice(0, 2)));
    await vi.advanceTimersByTimeAsync(0);
    expect(appended).toEqual([[...first]]);
    expect(buffer.timestampOffset).toBe(4);
    expect(session.waitingState!().isReady(0)).toBe(false);
    write.enqueue(tail.slice(2));
    write.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(appended.flat()).toEqual([...first, ...tail]);
    expect(session.waitingState!().isReady(0)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
  } finally { session.dispose(); }
});

it("retries an interrupted live stream once from the beginning as an ordinary file", async () => {
  const fixture = mediaFixture();
  vi.spyOn(fixture.video, "paused", "get").mockReturnValue(true);
  const normal = vi.fn(async () => new ArrayBuffer(300));
  const live = vi.fn(async (_range, _signal, _priority, emit) => {
    emit(new Uint8Array(90));
    throw new Error("disconnected");
  });
  const fail = vi.fn();
  const session = openCutStream(fixture.video, [{ start: 0, end: 4 }], 0, Object.assign(normal, { progressive: live }), fail);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    expect(live).toHaveBeenCalledTimes(1);
    expect(normal).toHaveBeenCalledTimes(1);
    expect(fixture.offsets).toEqual([0, 0]);
    expect(session.waitingState!().isReady(0)).toBe(true);
    expect(fail).not.toHaveBeenCalled();
  } finally { session.dispose(); }
});

it("discards a rejected live prefix before retrying without cutting into prepared neighbors", async () => {
  const fixture = mediaFixture();
  const { video, buffer, offsets, remove } = fixture;
  const paused = vi.spyOn(video, "paused", "get").mockReturnValue(false);
  const ranges = [0, 4, 8].map(start => ({ start, end: start + 4 }));
  // Report the old prefix until the browser processes the removal.
  Object.assign(buffer, { buffered: { length: 1, start: () => 4, end: () => 4.5 } });
  let reject!: (error: Error) => void, replace!: (bytes: ArrayBuffer) => void;
  const original = new Promise<ArrayBuffer>((_, no) => { reject = no; });
  const retry = new Promise<ArrayBuffer>(yes => { replace = yes; });
  const normal = vi.fn(async ({ start }: { start: number }) => start === 4 ? retry : new ArrayBuffer(1));
  const live = vi.fn(async ({ start }, _signal, _priority, emit) => {
    if (start !== 4) return new ArrayBuffer(1);
    emit(new Uint8Array(64));
    return original;
  });
  const fail = vi.fn();
  const session = openCutStream(video, ranges, 0, Object.assign(normal, { progressive: live }), fail, undefined, undefined,
    { end: () => undefined, resume: (_from, boundary) => boundary === 4 ? 8 : undefined });
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    expect(offsets).toEqual([0, 8]);
    paused.mockReturnValue(true);
    session.seek(4.1);
    session.finishSeek();
    await vi.advanceTimersByTimeAsync(0);
    expect(video.currentTime).toBe(4.1);
    expect(offsets).toEqual([0, 8, 4]);
    reject(new Error("Playback changed during rendering"));
    await vi.advanceTimersByTimeAsync(0);
    expect(remove).toHaveBeenCalledOnce();
    const [from, to] = remove.mock.calls[0]!;
    expect(from).toBeGreaterThan(4);
    expect(from).toBeLessThan(4.01);
    expect(to).toBeGreaterThan(7.99);
    expect(to).toBeLessThan(8);
    video.currentTime = 8.2;
    session.seek(4.2);
    session.finishSeek();
    expect(video.currentTime).toBe(8.2);
    replace(new ArrayBuffer(128));
    await vi.advanceTimersByTimeAsync(0);
    expect(video.currentTime).toBe(4.2);
    expect(offsets).toEqual([0, 8, 4, 4]);
    expect(fail).not.toHaveBeenCalled();
  } finally { session.dispose(); }
});

it("waits for a cancelled prefix append to drain before replacing it on a rapid return seek", async () => {
  const fixture = mediaFixture();
  const { video, buffer, remove, offsets } = fixture;
  vi.spyOn(video, "paused", "get").mockReturnValue(true);
  Object.assign(buffer, { buffered: { length: 1, start: () => 4, end: () => 4.5 } });
  const ranges = [0, 4, 8, 12, 16].map(start => ({ start, end: start + 4 }));
  vi.spyOn(buffer, "appendBuffer").mockImplementationOnce(() => { buffer.updating = true; });
  let first: AbortSignal | undefined;
  const stalled = new Promise<ArrayBuffer>(() => {});
  const live = vi.fn(async ({ start }, signal, _priority, emit) => {
    if (start !== 4) return stalled;
    if (first) return new ArrayBuffer(64);
    first = signal;
    emit(new Uint8Array(64));
    return stalled;
  });
  const fail = vi.fn();
  const session = openCutStream(video, ranges, 4.1, Object.assign(() => stalled, { progressive: live }), fail);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    session.seek(12.2);
    session.finishSeek();
    expect(first?.aborted).toBe(true);
    video.currentTime = 12.2;
    session.seek(4.2);
    session.finishSeek();
    expect(remove).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(12.2);
    buffer.updating = false;
    buffer.dispatchEvent(new Event("updateend"));
    await vi.advanceTimersByTimeAsync(0);
    expect(remove).toHaveBeenCalledOnce();
    expect(offsets).toEqual([4]);
    expect(session.waitingState!().isReady(1)).toBe(true);
    expect(video.currentTime).toBe(4.2);
    expect(fail).not.toHaveBeenCalled();
  } finally { session.dispose(); }
});

it.each([true, false])("uses matched head and tail windows only with engine support (%s)", async supported => {
  const fixture = mediaFixture();
  const { video } = fixture;
  vi.spyOn(video, "paused", "get").mockReturnValue(true);
  vi.spyOn(api, "fileUrl").mockImplementation(path => "https://scarlet.invalid/api" + path);
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/priority")) return new Response(null, { status: 204 });
    requests.push([url.searchParams.get("window"), JSON.parse(String(init.body)).range]);
    return new Response(new Uint8Array(32), { headers: supported ? { "X-Scarlet-Playback-Windows": "1" } : {} });
  });
  const original = [0, 4, 8, 12, 16].map(start => ({ start, end: start + 4 }));
  const fail = vi.fn();
  const session = openCutStream(video, original, 0, playbackLoader("project", "cut", 30), fail);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    session.seek(11.8);
    session.finishSeek();
    const end = supported ? 13 : 16;
    expect(session.startBuffer?.()).toEqual({ start: 11.8, end });
    const ready = session.bufferThrough(11.8, end, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    await ready;
    expect(requests).toEqual([[null, original[0]], ...(supported
      ? [["1", { start: 11.5, end: 12 }], ["1", { start: 12, end: 13 }]]
      : [[null, original[2]], [null, original[3]]])]);
    expect(original).toHaveLength(5);
    if (supported) {
      // Both sides of the split stay reachable, including a later backwards seek.
      session.seek(13.2);
      session.finishSeek();
      await vi.advanceTimersByTimeAsync(0);
      expect(requests.at(-1)).toEqual(["1", { start: 13, end: 16 }]);
      session.seek(9);
      session.finishSeek();
      await vi.advanceTimersByTimeAsync(0);
      expect(requests.at(-1)).toEqual(["1", { start: 8, end: 11.5 }]);
      expect(fixture.offsets).toEqual([0, 11.5, 12, 13, 8]);
    }
    expect(fail).not.toHaveBeenCalled();
  } finally { session.dispose(); }
});

it("keeps later buffered media and outstanding reads on their original clocks after a backward seek", async () => {
  const fixture = mediaFixture();
  vi.spyOn(fixture.video, "paused", "get").mockReturnValue(true);
  const ranges = [0, 4, 8, 12, 16, 20, 24].map(start => ({ start, end: start + 4 }));
  const reads: number[] = [];
  let finish!: (bytes: ArrayBuffer) => void;
  const load = Object.assign(async ({ start }: { start: number }) => {
    reads.push(start);
    if (start === 12) return new Promise<ArrayBuffer>(resolve => { finish = resolve; });
    return new ArrayBuffer(5);
  }, { windowFps: 30 });
  const stream = openCutStream(fixture.video, ranges, 16, load, vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    stream.seek(12.2);
    stream.finishSeek();
    stream.seek(11.85);
    stream.finishSeek();
    finish(new ArrayBuffer(17));
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.offsets).toEqual([16, 11.5, 12]);
    stream.seek(16.2);
    stream.finishSeek();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual([16, 12, 11.5]);
    expect(fixture.video.currentTime).toBeCloseTo(16.2);
  } finally { stream.dispose(); }
});

it("coalesces a new decoder's first drag before asking for its landing window", async () => {
  const fixture = mediaFixture();
  vi.spyOn(fixture.video, "paused", "get").mockReturnValue(true);
  const load = Object.assign(vi.fn(async (_r: { start: number }) => new ArrayBuffer(32)), { windowFps: 30 });
  const stream = openCutStream(fixture.video, [{ start: 0, end: 4 }, { start: 4, end: 8 }], 1.4, load, vi.fn());
  try {
    stream.seek(1.4);
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(35);
    expect(load).not.toHaveBeenCalled();
    stream.seek(3.8);
    stream.finishSeek();
    await vi.advanceTimersByTimeAsync(0);
    expect(load.mock.calls.map(([r]) => r)).toEqual([
      { start: 3.5, end: 4, window: true }, { start: 4, end: 5, window: true },
    ]);
  } finally { stream.dispose(); }
});

it.each([1.790, 2.257])("lets a cold seek land before starting speculative work with %s seconds left", async remaining => {
  const fixture = mediaFixture();
  const { video, buffer } = fixture;
  const paused = vi.spyOn(video, "paused", "get").mockReturnValue(true);
  const ranges = [0, 4, 8, 12].map(start => ({ start, end: start + 4 }));
  const requests: number[] = [];
  let prefix!: (bytes: Uint8Array<ArrayBuffer>) => void;
  let end = 4;
  Object.assign(buffer, { buffered: { length: 1, start: () => 4, end: () => end } });
  const stalled = new Promise<ArrayBuffer>(() => {});
  const load = Object.assign(async ({ start }: { start: number }) => {
    requests.push(start);
    return stalled;
  }, { windowFps: 30, progressive: vi.fn(async ({ start }, _signal, _priority, emit) => {
    requests.push(start);
    prefix = emit;
    return stalled;
  }) });
  const session = openCutStream(video, ranges, 0, load, vi.fn());
  try {
    session.seek(8 - remaining);
    fixture.media.dispatchEvent(new Event("sourceopen"));
    session.finishSeek();
    paused.mockReturnValue(false);
    video.dispatchEvent(new Event("play"));
    video.dispatchEvent(new Event("waiting"));
    expect(requests).toEqual([4]);
    end = 4.5;
    prefix(new Uint8Array(32));
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toEqual([4]);
    end = 7;
    prefix(new Uint8Array(64));
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toEqual([4, 8]);
  } finally { session.dispose(); }
});

it("updates future edited sections in place without disturbing the currently playing buffer", async () => {
  const fixture = mediaFixture();
  const { video, offsets, remove } = fixture;
  const ranges = Array.from({ length: 12 }, (_, i) => ({ start: i * 4, end: (i + 1) * 4 }));
  const loadV1 = vi.fn(async () => new ArrayBuffer(1));
  const stream = openCutStream(video, ranges, 8.5, loadV1, vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    // Initial playhead at 8.5 buffered sections 2..6 ([8..28]).
    expect(offsets).toEqual([8, 12, 16, 20, 24]);
    expect(stream.canLiveUpdate?.()).toBe(true);
    expect(stream.isCurrentReady?.()).toBe(true);
    offsets.length = 0;

    // A graphic lands at [20, 24] (section 5): keep [8, 12], [12, 16], [16, 20] intact, sweep from 20 onward,
    // fetch section 5 from v2, and re-append unchanged section 6 from RAM without re-fetching it.
    const loadV2 = vi.fn(async (_r: { start: number; end: number }) => new ArrayBuffer(2));
    stream.update!(ranges, loadV2, { delta: 0, changedAfter: [{ start: 20, end: 24 }], currentNewIndex: 2 });
    await vi.advanceTimersByTimeAsync(0);

    expect(remove).toHaveBeenCalledWith(expect.closeTo(20.001, 3), expect.any(Number));
    expect(loadV2.mock.calls.map(([r]) => r.start)).toEqual([20]);
    expect(offsets).toEqual([20, 24]);
    expect(video.currentTime).toBe(8.5);
    expect(stream.sourceTime()).toBe(8.5);
  } finally { stream.dispose(); }
});

it("absorbs earlier cuts via a live clock shift without seeking or evicting unchanged buffered sections", async () => {
  const fixture = mediaFixture();
  const { video, offsets, remove } = fixture;
  const rangesV1 = Array.from({ length: 15 }, (_, i) => ({ start: i * 4, end: (i + 1) * 4 })); // 0..60
  const loadV1 = vi.fn(async () => new ArrayBuffer(1));
  const stream = openCutStream(video, rangesV1, 21.5, loadV1, vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    // Buffered media [20, 24], [24, 28], [28, 32], [32, 36], [36, 40].
    expect(offsets).toEqual([20, 24, 28, 32, 36]);
    offsets.length = 0;

    // Earlier cut removed 3s at [4, 7] -> delta = -3. Later sections shift -3s on timeline (17..57)
    // while occupying the exact same media timestamps (20..60).
    const rangesV2 = [
      { start: 0, end: 4 }, { start: 4, end: 5 }, { start: 5, end: 9 }, { start: 9, end: 13 }, { start: 13, end: 17 },
      ...Array.from({ length: 10 }, (_, i) => ({ start: 17 + i * 4, end: 21 + i * 4 })),
    ];
    const loadV2 = vi.fn(async (_r: { start: number; end: number }) => new ArrayBuffer(2));
    stream.update!(rangesV2, loadV2, { delta: -3, changedAfter: [{ start: 4, end: 4 }], currentNewIndex: 5 });
    await vi.advanceTimersByTimeAsync(0);

    // Decoder clock never moved, no buffer eviction occurred, timeline clock shifted cleanly by -3s.
    expect(video.currentTime).toBe(21.5);
    expect(stream.clockShift?.()).toBe(-3);
    expect(stream.sourceTime()).toBeCloseTo(18.5, 4);
    expect(remove).not.toHaveBeenCalled();
    expect(loadV2).not.toHaveBeenCalled();

    // Advance playback into the next section (media 25.0 = timeline 22.0): fetches v2 section [37, 41]
    // and appends it seamlessly at media timestamp 37 - (-3) = 40.
    video.currentTime = 25;
    video.dispatchEvent(new Event("timeupdate"));
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.sourceTime()).toBeCloseTo(22, 4);
    expect(loadV2.mock.calls.map(([r]) => [r.start, r.end])).toEqual([[37, 41]]);
    expect(offsets).toEqual([40]);
  } finally { stream.dispose(); }
});

it("handles cumulative earlier cuts and duration changes safely across an in-flight append", async () => {
  const fixture = mediaFixture();
  const { video, offsets, remove } = fixture;
  const rangesV1 = Array.from({ length: 12 }, (_, i) => ({ start: i * 4, end: (i + 1) * 4 })); // 0..48
  const loadV1 = vi.fn(async () => new ArrayBuffer(1));
  const stream = openCutStream(video, rangesV1, 21, loadV1, vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    offsets.length = 0;

    // Cut 2s before playhead (delta = -2) AND trim 4s off the end (new duration = 42, media duration = 44 < 48).
    const rangesV2 = [
      { start: 0, end: 4 }, { start: 4, end: 6 }, { start: 6, end: 10 }, { start: 10, end: 14 }, { start: 14, end: 18 },
      ...Array.from({ length: 6 }, (_, i) => ({ start: 18 + i * 4, end: 22 + i * 4 })),
    ]; // 0..42
    const loadV2 = vi.fn(async () => new ArrayBuffer(2));
    stream.update!(rangesV2, loadV2, { delta: -2, changedAfter: [{ start: 4, end: 4 }, { start: 42, end: 42 }], currentNewIndex: 5 });
    await vi.advanceTimersByTimeAsync(0);

    expect(stream.clockShift?.()).toBe(-2);
    expect(stream.sourceTime()).toBeCloseTo(19, 4);
    expect(remove).toHaveBeenCalled();
    expect(fixture.media.duration).toBeCloseTo(44, 3);

    // A second earlier cut removes another 2s (cumulative clockShift = -4) and extends the end by +4s.
    const rangesV3 = [
      { start: 0, end: 4 }, { start: 4, end: 8 }, { start: 8, end: 12 }, { start: 12, end: 16 },
      ...Array.from({ length: 7 }, (_, i) => ({ start: 16 + i * 4, end: 20 + i * 4 })),
    ]; // 0..44 -> media duration 44 - (-4) = 48
    const loadV3 = vi.fn(async () => new ArrayBuffer(3));
    stream.update!(rangesV3, loadV3, { delta: -2, changedAfter: [{ start: 4, end: 4 }, { start: 40, end: 44 }], currentNewIndex: 4 });
    await vi.advanceTimersByTimeAsync(0);

    expect(stream.clockShift?.()).toBe(-4);
    expect(stream.sourceTime()).toBeCloseTo(17, 4);
    expect(fixture.media.duration).toBeCloseTo(48, 3);
  } finally { stream.dispose(); }
});

it("keeps a shifted read and its priority ticket, but discards a late result from an edited section", async () => {
  const fixture = mediaFixture();
  const { video, offsets } = fixture;
  vi.spyOn(video, "readyState", "get").mockReturnValue(4);
  const original = [0, 4, 8, 12, 16, 20].map(start => ({ start, end: start + 4 }));
  const finish = new Map<number, (bytes: ArrayBuffer) => void>();
  const old = Object.assign(vi.fn(({ start }: { start: number }, _signal: AbortSignal) =>
    new Promise<ArrayBuffer>(resolve => finish.set(start, resolve))), { setPriority: vi.fn() });
  const next = Object.assign(vi.fn(async () => new ArrayBuffer(1)), { setPriority: vi.fn() });
  const stream = openCutStream(video, original, 8.5, old, vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    const [first, following] = old.mock.calls;
    // Remove four seconds behind the playhead and change only the old 12–16 section.
    stream.update!(original.slice(0, -1), next, { delta: -4, changedAfter: [{ start: 8, end: 12 }], currentNewIndex: 1 });
    expect(first![1].aborted).toBe(false);
    expect(following![1].aborted).toBe(true);
    finish.get(12)!(new ArrayBuffer(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(offsets).toEqual([]);
    finish.get(8)!(new ArrayBuffer(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(offsets).toEqual([8, 12, 16, 20]);
    expect(stream.sourceTime()).toBe(4.5);
    expect(next).toHaveBeenCalledTimes(3);
  } finally { stream.dispose(); }
});

it("uses the original ticket to promote a loading neighbor kept across a live edit", async () => {
  const fixture = mediaFixture();
  vi.spyOn(fixture.video, "readyState", "get").mockReturnValue(4);
  const ranges = [0, 4, 8, 12].map(start => ({ start, end: start + 4 }));
  const old = Object.assign(vi.fn(async ({ start }: { start: number }, _signal: AbortSignal) =>
    start === 0 ? new ArrayBuffer(1) : new Promise<ArrayBuffer>(() => {})), { setPriority: vi.fn() });
  const next = Object.assign(vi.fn(async () => new ArrayBuffer(1)), { setPriority: vi.fn() });
  const stream = openCutStream(fixture.video, ranges, 0, old, vi.fn());
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    const signal = old.mock.calls[1]![1];
    stream.update!(ranges, next, { delta: 0, changedAfter: [{ start: 12, end: 16 }], currentNewIndex: 0 });
    fixture.video.currentTime = 3.9;
    fixture.video.dispatchEvent(new Event("timeupdate"));
    expect(old.setPriority).toHaveBeenCalledWith(signal, "playback");
    expect(next.setPriority).not.toHaveBeenCalled();
    expect(signal.aborted).toBe(false);
  } finally { stream.dispose(); }
});

it("restores a silently evicted neighbor when the native clock stops one frame short", async () => {
  const fixture = mediaFixture();
  const { video, buffer, offsets } = fixture;
  const state = vi.spyOn(video, "readyState", "get").mockReturnValue(4);
  let end = 0;
  const append = buffer.appendBuffer.bind(buffer);
  buffer.appendBuffer = () => { end = Math.max(end, buffer.timestampOffset + 4); append(); };
  Object.defineProperty(buffer, "buffered", { get: () => ({ length: end ? 1 : 0, start: () => 0, end: () => end }) });
  const load = vi.fn(async () => new ArrayBuffer(1));
  const fail = vi.fn();
  const stream = openCutStream(video, [0, 4, 8, 12, 16].map(start => ({ start, end: start + 4 })), 0, load, fail);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    expect(offsets).toEqual([0, 4, 8, 12, 16]);
    end = 16;
    video.currentTime = 15.99;
    state.mockReturnValue(2);
    for (let i = 0; i < 3; i++) {
      video.dispatchEvent(new Event("waiting"));
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(fail).not.toHaveBeenCalled();
    expect(offsets).toEqual([0, 4, 8, 12, 16, 16]);
    expect(load).toHaveBeenCalledTimes(5);
  } finally { stream.dispose(); }
});

it("keeps the paused picture when lookahead fills the decoder and retries its bytes when needed", async () => {
  const fixture = mediaFixture();
  const { video, buffer, offsets } = fixture;
  vi.spyOn(video, "readyState", "get").mockReturnValue(4);
  const paused = vi.spyOn(video, "paused", "get").mockReturnValue(true);
  const append = buffer.appendBuffer.bind(buffer);
  let full = true;
  buffer.appendBuffer = () => {
    if (full && buffer.timestampOffset === 4) throw new DOMException("Full", "QuotaExceededError");
    append();
  };
  const load = vi.fn(async (_range: { start: number }) => new ArrayBuffer(1));
  const fail = vi.fn();
  const stream = openCutStream(video, [0, 4, 8, 12, 16].map(start => ({ start, end: start + 4 })), 0, load, fail);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(load.mock.calls.map(([r]) => r.start)).toContain(4);
    expect(offsets).toEqual([0]);
    expect(fail).not.toHaveBeenCalled();
    expect(video.src).toBe("blob:preview");
    full = false;
    paused.mockReturnValue(false);
    video.currentTime = 3.5;
    video.dispatchEvent(new Event("play"));
    await vi.advanceTimersByTimeAsync(0);
    expect(offsets).toEqual([0, 4]);
    expect(load.mock.calls.filter(([r]) => r.start === 4)).toHaveLength(1);
  } finally { stream.dispose(); }
});

it("evicts optional media before retrying a required append and bounds permanent quota failure", async () => {
  const fixture = mediaFixture();
  const { video, buffer, offsets } = fixture;
  vi.spyOn(video, "readyState", "get").mockReturnValue(4);
  const append = buffer.appendBuffer.bind(buffer);
  let attempts = 0;
  buffer.appendBuffer = () => {
    if (buffer.timestampOffset === 24) {
      attempts++;
      throw new DOMException("Full", "QuotaExceededError");
    }
    append();
  };
  const fail = vi.fn();
  const stream = openCutStream(video, Array.from({ length: 8 }, (_, i) => ({ start: 4 * i, end: 4 * i + 4 })),
    0, async () => new ArrayBuffer(1), fail);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    expect(offsets).toEqual([0, 4, 8, 12, 16]);
    stream.seek(24);
    stream.finishSeek();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.remove).toHaveBeenCalled();
    expect(attempts).toBe(2);
    expect(fail).toHaveBeenCalledOnce();
  } finally { stream.dispose(); }
});

it("limits standby connections across three paused monitors and promotes a queued monitor on Play", async () => {
  const sessions: ReturnType<typeof openCutStream>[] = [];
  vi.spyOn(api, "fileUrl").mockImplementation(path => "https://scarlet.invalid/api" + path);
  const standby: AbortSignal[] = [];
  const foreground: string[] = [];
  const controls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: URL | string, init: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/priority")) {
      controls.push(JSON.parse(String(init.body)).priority);
      return new Response(null, { status: 204 });
    }
    const priority = url.searchParams.get("priority");
    if (priority === "standby") {
      standby.push(init.signal!);
      return new Promise<Response>(() => {});
    }
    if (priority === "playback") foreground.push(url.pathname);
    return new Response(new Uint8Array([1]));
  }));
  const monitors: { video: HTMLVideoElement; play(): void; offsets: number[] }[] = [];
  try {
    for (let i = 0; i < 3; i++) {
      const fixture = mediaFixture();
      const paused = vi.spyOn(fixture.video, "paused", "get").mockReturnValue(true);
      vi.spyOn(fixture.video, "readyState", "get").mockReturnValue(4);
      monitors.push({ ...fixture, play: () => { paused.mockReturnValue(false); } });
      sessions.push(openCutStream(fixture.video, [0, 4, 8, 12].map(start => ({ start, end: start + 4 })),
        0, playbackLoader("project" + i, "v1"), vi.fn()));
      fixture.media.dispatchEvent(new Event("sourceopen"));
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(standby).toHaveLength(2);
    expect(foreground).toHaveLength(3);
    const play = (i: number) => {
      const monitor = monitors[i]!;
      monitor.play();
      monitor.video.currentTime = 3.95;
      monitor.video.dispatchEvent(new Event("play"));
    };
    play(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(foreground.at(-1)).toContain("/project2/renders");
    expect(monitors[2]!.offsets).toContain(4);
    play(0);
    expect(controls).toContain("playback");
  } finally { for (const session of sessions) session.dispose(); }
  expect(standby.every(signal => signal.aborted)).toBe(true);
});

it.each(["503", "network", "timeout", "transient"])("recovers from %s while promoting a parked decoder", async failure => {
  const fixture = mediaFixture();
  const { video, offsets } = fixture;
  let parked: number | undefined = 2;
  vi.spyOn(api, "fileUrl").mockImplementation(path => "https://scarlet.invalid/api" + path);
  let waiting!: AbortSignal;
  let release!: (value: Response) => void;
  const attempts: number[] = [];
  const reads: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: URL | string, init: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/priority")) {
      attempts.push(JSON.parse(String(init.body)).revision);
      if (failure === "network") throw new TypeError("Disconnected");
      if (failure === "timeout") return new Promise<Response>((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      });
      if (failure === "transient" && attempts.length === 2) {
        release(new Response(new Uint8Array([1])));
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 503 });
    }
    reads.push(url.searchParams.get("priority")!);
    if (reads.length > 1) return new Response(new Uint8Array([1]));
    waiting = init.signal!;
    return new Promise<Response>(resolve => { release = resolve; });
  }));
  const fail = vi.fn();
  const stream = openCutStream(video, [{ start: 0, end: 4 }], 2, playbackLoader("p", "v1"), fail, undefined, () => parked);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    parked = undefined;
    video.dispatchEvent(new Event("play"));
    await vi.advanceTimersByTimeAsync(6500);
    expect(attempts).toEqual([1, 2]);
    expect(waiting.aborted).toBe(failure !== "transient");
    expect(reads).toEqual(failure === "transient" ? ["standby"] : ["standby", "playback"]);
    expect(offsets).toEqual([0]);
    expect(fail).not.toHaveBeenCalled();
  } finally { stream.dispose(); }
});

it("discards progressive bytes before a budget-parked read resumes from byte zero", async () => {
  const fixture = mediaFixture();
  const { video, buffer } = fixture;
  vi.spyOn(video, "paused", "get").mockReturnValue(true);
  vi.spyOn(api, "fileUrl").mockImplementation(path => "https://scarlet.invalid/api" + path);
  const appended: number[][] = [];
  vi.spyOn(buffer, "appendBuffer").mockImplementation((...args: unknown[]) => {
    appended.push([...new Uint8Array(args[0] as ArrayBuffer)]);
    queueMicrotask(() => buffer.dispatchEvent(new Event("updateend")));
  });
  const held = new AbortController();
  const readers = [1, 2].map(() =>
    withVideoRequest("stream", held.signal, () => false, () => new Promise(() => {})).catch(() => {}));
  const prefix = movieBox("mdat", 3);
  let first: AbortSignal | undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: URL | string, init: RequestInit) => {
    if (new URL(input).pathname.endsWith("/priority")) return new Response(null, { status: 204 });
    if (JSON.parse(String(init.body)).range.start === 4) return new Response(Uint8Array.of(4));
    if (first) return new Response(Uint8Array.of(0, 1));
    first = init.signal!;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(prefix);
      init.signal!.addEventListener("abort", () => controller.error(init.signal!.reason));
    } }), { headers: { "X-Scarlet-Progressive": "1" } });
  }));
  const fail = vi.fn();
  const stream = openCutStream(video, [{ start: 0, end: 4 }, { start: 4, end: 8 }], 0, playbackLoader("p", "v1"), fail);
  try {
    fixture.media.dispatchEvent(new Event("sourceopen"));
    await vi.advanceTimersByTimeAsync(0);
    expect(appended).toEqual([[...prefix]]);
    stream.seek(4);
    stream.finishSeek();
    await vi.advanceTimersByTimeAsync(0);
    expect(first?.aborted).toBe(true);
    stream.seek(0);
    stream.finishSeek();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.remove).toHaveBeenCalled();
    expect(appended).toEqual([[...prefix], [4], [0, 1]]);
    expect(fail).not.toHaveBeenCalled();
  } finally { stream.dispose(); held.abort(); await Promise.all(readers); }
});
