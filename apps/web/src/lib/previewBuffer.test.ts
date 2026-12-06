import { afterEach, expect, it, vi } from "vitest";
import { fetchPreviewChunk, PreviewBuffer } from "./previewBuffer";

const fetch = vi.hoisted(() => vi.fn<typeof globalThis.fetch>());
vi.mock("./client", () => ({ loggedFetch: fetch }));
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const response = (next: string, id = 1) => new Response(Uint8Array.of(id), { headers: { "X-Scarlet-Next-Start": next } });
const request = (i = 0) => new URL(String(fetch.mock.calls[i]![0])).searchParams;
const signal = (i = 0) => fetch.mock.calls[i]![1]!.signal!;
const url = "https://engine.test/preview?auth=saved";

afterEach(() => fetch.mockReset());

function setup(start = 2, end = 3, next: string | null = "3.021000", duration = 100) {
  const video = Object.assign(new EventTarget(), { currentTime: start, paused: true });
  const ms = Object.assign(new EventTarget(), {
    duration, readyState: "open",
    endOfStream: vi.fn(() => { ms.readyState = "ended"; }),
  });
  let ranges = [[start, end]];
  const sb = Object.assign(new EventTarget(), {
    updating: false,
    buffered: { get length() { return ranges.length; }, start: (i: number) => ranges[i]![0], end: (i: number) => ranges[i]![1] },
    appendBuffer: vi.fn((_bytes: Uint8Array) => { sb.updating = true; }),
    remove: vi.fn((_from: number, _to: number) => { ms.readyState = "open"; sb.updating = true; }),
  });
  const finish = (...updated: number[][]) => {
    ranges = updated;
    sb.updating = false;
    sb.dispatchEvent(new Event("updateend"));
  };
  const fail = vi.fn();
  const buffer = new PreviewBuffer(video as HTMLVideoElement, ms as unknown as MediaSource, sb as unknown as SourceBuffer,
    url, duration, { bytes: Uint8Array.of(0), next }, fail);
  const seek = (t: number) => { video.currentTime = t; buffer.update(true); };
  return { buffer, video, ms, sb, finish, fail, seek };
}

it("keeps the target through metadata-only events and a stale forward clock after Play", () => {
  const { video, buffer, fail } = setup(0, 18, null, 18);
  try {
    Object.assign(video, { readyState: 1, playbackRate: 1 });
    buffer.seek(6);
    video.dispatchEvent(new Event("seeked"));
    expect(buffer.requestedTime).toBe(6);
    Object.assign(video, { readyState: 4, paused: false, currentTime: 15 });
    video.dispatchEvent(new Event("timeupdate"));
    expect(video.currentTime).toBe(6);
    video.dispatchEvent(new Event("canplay"));
    expect(buffer.requestedTime).toBeUndefined();
    expect(fail).not.toHaveBeenCalled();
  } finally { buffer.dispose(); }
});

it("uses the file at the latest target if a buffered repair never lands", () => {
  vi.useFakeTimers();
  const { video, buffer, fail } = setup(0, 18, null, 18);
  try {
    buffer.seek(15);
    vi.advanceTimersByTime(1800);
    buffer.seek(6);
    video.currentTime = 15;
    video.dispatchEvent(new Event("seeked"));
    vi.advanceTimersByTime(800);
    expect(fail).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1800);
    expect(fail).toHaveBeenCalledExactlyOnceWith("preview-seek-timeout");
    expect(buffer.requestedTime).toBe(6);
  } finally { buffer.dispose(); vi.useRealTimers(); }
});

it("keeps fetching the requested frame if an old append restores the previous clock", async () => {
  const { video, buffer, sb, finish } = setup();
  try {
    fetch.mockResolvedValueOnce(response("36"));
    sb.updating = true;
    buffer.seek(35);
    video.currentTime = 2;
    finish([2, 3]);
    await flush();
    expect(request().get("start")).toBe("35");
    expect(sb.remove).toHaveBeenCalledOnce();
  } finally { buffer.dispose(); }
});

it("falls back if a read stalls even while the clock keeps ticking", () => {
  vi.useFakeTimers();
  const { seek, buffer, fail } = setup();
  try {
    fetch.mockReturnValueOnce(new Promise(() => {}));
    seek(35);
    vi.advanceTimersByTime(4000);
    buffer.update();
    vi.advanceTimersByTime(1100);
    expect(fail).toHaveBeenCalledWith("preview-timeout");
    expect(signal().aborted).toBe(true);
  } finally { buffer.dispose(); vi.useRealTimers(); }
});

it("bounds a stalled append and clears the deadline once the requested frame is buffered", async () => {
  for (const lands of [true, false]) {
    const { seek, finish, buffer, fail, sb } = setup();
    fetch.mockResolvedValueOnce(response("36"));
    seek(35);
    await flush();
    vi.useFakeTimers();
    try {
      finish();
      expect(sb.appendBuffer).toHaveBeenCalledTimes(1);
      if (lands) finish([35, 36]);
      vi.advanceTimersByTime(5100);
      expect(fail).toHaveBeenCalledTimes(lands ? 0 : 1);
    } finally { buffer.dispose(); vi.useRealTimers(); }
  }
});

it("uses a short authenticated first read and preserves the exact continuation cursor", async () => {
  fetch.mockResolvedValueOnce(response("2.010000")).mockResolvedValueOnce(response("end"));
  const abort = new AbortController();
  const first = await fetchPreviewChunk(url, 0.9, abort.signal);
  expect(first).toEqual({ bytes: Uint8Array.of(1), next: "2.010000" });
  expect(Object.fromEntries(request())).toEqual({ auth: "saved", fmp4: "preview", start: "0.9", seconds: "1" });
  expect(signal()).toBe(abort.signal);
  expect((await fetchPreviewChunk(url, first.next!, abort.signal, true)).next).toBeNull();
  expect(Object.fromEntries(request(1))).toMatchObject({ start: "2.010000", continue: "1", seconds: "4" });
});

it("lands a paused distant seek, ignores late bytes, and continues only from the new tail", async () => {
  const { seek, sb, finish, video, buffer, fail } = setup();
  let stale!: (r: Response) => void;
  fetch.mockImplementationOnce(() => new Promise(resolve => { stale = resolve; }))
    .mockResolvedValueOnce(response("41.000045", 2)).mockResolvedValueOnce(response("46"));
  seek(20);
  seek(40);
  expect(signal().aborted).toBe(true);
  await flush();
  expect(sb.remove).toHaveBeenCalledTimes(1);
  finish();
  stale(response("21"));
  await flush();
  expect(sb.appendBuffer.mock.calls).toEqual([[Uint8Array.of(2)]]);
  finish([39.7, 40.98]);
  expect(fetch).toHaveBeenCalledTimes(2);
  video.paused = false;
  buffer.update();
  await flush();
  expect(request(2).get("start")).toBe("41.000045");
  expect(request(2).get("continue")).toBe("1");
  expect(fail).not.toHaveBeenCalled();
});

it("cancels an excursion back to buffered footage without disturbing the original tail", async () => {
  const { seek, video, buffer, sb } = setup();
  fetch.mockResolvedValueOnce(response("31")).mockResolvedValueOnce(response("8"));
  seek(30);
  seek(2.5);
  expect(signal().aborted).toBe(true);
  video.paused = false;
  buffer.update();
  await flush();
  expect(request(1).get("start")).toBe("3.021000");
  expect(sb.remove).not.toHaveBeenCalled();
});

it("honors a newer seek during removal, and handles a rounding gap", async () => {
  const { seek, video, sb, finish, fail } = setup();
  fetch.mockResolvedValueOnce(response("25")).mockResolvedValueOnce(response("11", 2));
  seek(24);
  await flush();
  seek(10);
  finish();
  await flush();
  expect(sb.appendBuffer.mock.calls).toEqual([[Uint8Array.of(2)]]);
  finish([10.000000001, 11]);
  expect(video.currentTime).toBe(10.000000001);
  expect(fail).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("steps one frame back across the start of the buffered window", async () => {
  const { seek, video, sb } = setup(10, 13, "13");
  fetch.mockResolvedValueOnce(response("11"));
  seek(10 - 1 / 60);
  await flush();
  expect(video.currentTime).toBe(10 - 1 / 60);
  expect(Number(request().get("start"))).toBe(10 - 1 / 60);
  expect(sb.remove).toHaveBeenCalledTimes(1);
});

it("extends while paused on a shorter audio boundary and trims only on append", async () => {
  const { seek, sb, finish, fail } = setup(0, 14.98, "15");
  fetch.mockResolvedValueOnce(response("19"));
  seek(15);
  await flush();
  expect(request().get("continue")).toBe("1");
  expect(sb.remove).toHaveBeenCalledWith(0, 9);
  finish([9, 14.98]);
  expect(sb.appendBuffer).toHaveBeenCalledTimes(1);
  finish([9, 19]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fail).not.toHaveBeenCalled();
});

it("ends once on the last packet and restores the full clock after seeking back", async () => {
  const { seek, ms, finish, fail } = setup(95, 99.98, null);
  seek(100);
  seek(99.9);
  expect(ms.endOfStream).toHaveBeenCalledTimes(1);
  ms.duration = 99.98;
  fetch.mockResolvedValueOnce(response("2"));
  seek(1);
  await flush();
  finish();
  finish([0.5, 2]);
  expect(ms.duration).toBe(100);
  expect(fail).not.toHaveBeenCalled();
});

it("falls back once when a cursor cannot advance and detaches on disposal", async () => {
  const { video, buffer, sb, ms, fail } = setup();
  fetch.mockResolvedValueOnce(response("3.021"));
  video.paused = false;
  buffer.update();
  await flush();
  sb.dispatchEvent(new Event("error"));
  ms.dispatchEvent(new Event("sourceclose"));
  buffer.update();
  expect(fail).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("does not loop on an unplayable seek or continue a disposed request", async () => {
  const a = setup();
  fetch.mockResolvedValueOnce(response("21"));
  a.seek(20);
  await flush();
  a.finish();
  a.finish([19, 19.5]);
  expect(a.fail).toHaveBeenCalledTimes(1);
  const b = setup();
  fetch.mockResolvedValueOnce(response("41"));
  b.seek(40);
  b.buffer.dispose();
  await flush();
  expect(signal(1).aborted).toBe(true);
  expect(b.sb.remove).not.toHaveBeenCalled();
  expect(b.fail).not.toHaveBeenCalled();
});

it("waits for an in-flight append, then honors the latest seek and never follows the stale tail", async () => {
  const { buffer, video, sb, finish, seek, fail } = setup();
  fetch.mockResolvedValueOnce(response("7")).mockResolvedValueOnce(response("51", 2));
  video.paused = false;
  buffer.update();
  await flush();
  expect(sb.updating).toBe(true);
  video.paused = true;
  seek(40);
  seek(50);
  finish([2, 7]);
  await flush();
  expect(Object.fromEntries(request(1))).toMatchObject({ start: "50", seconds: "1" });
  finish();
  finish([49.5, 51]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fail).not.toHaveBeenCalled();
});

it("bounds forward reads during playback and leaves the final padded packet intact", async () => {
  const { buffer, video, ms, finish, fail } = setup(80, 91, "91");
  video.paused = false;
  buffer.update();
  expect(fetch).not.toHaveBeenCalled();
  video.currentTime = 82;
  fetch.mockResolvedValueOnce(response("end"));
  buffer.update();
  await flush();
  ms.duration = 100.012;
  finish([80, 100]);
  expect(ms.duration).toBe(100.012);
  expect(ms.endOfStream).toHaveBeenCalledTimes(1);
  expect(fail).not.toHaveBeenCalled();
});
