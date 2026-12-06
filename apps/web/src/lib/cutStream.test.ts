// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../stores/player";
import { joinClock } from "./joinClock";
import { openCutStream, playbackLoader } from "./cutStream";
import { api } from "./client";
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
