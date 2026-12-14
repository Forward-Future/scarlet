// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pauseForScrub, player } from "./player";
import { usePlayerStore } from "../stores/player";
import {
  attachFastFileStream,
  BoxFramer,
  canStreamFmp4Url,
  extractCodecsFromInit,
  fmp4StreamUrl,
  isFastStreamSwapping,
  isPreparedPreview,
  needsFastPlaybackStream,
  notifyFastStreamParked,
  notifyFastStreamPause,
  notifyFastStreamPlay,
  notifyFastStreamScrubStart,
  notifyFastStreamSeek,
  notifyFastStreamSourceChange,
  resetFastStreamCache,
  resolveSupportedMime,
} from "./fastFileStream";

function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const payloadLen = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(8 + payloadLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let off = 8;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function makeAvcInit(includeAudio = true): Uint8Array {
  const avcC = box("avcC", new Uint8Array([1, 0x64, 0x00, 0x1f, 0xff]));
  const avc1 = box("avc1", new Uint8Array(78), avcC);
  const vStsd = box("stsd", new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), avc1);
  const vTrak = box("trak", box("mdia", box("minf", box("stbl", vStsd))));

  const traks = [vTrak];
  if (includeAudio) {
    // ESDS with ES_Descriptor(0x03) -> DecoderConfigDescriptor(0x04, oti=0x40) -> DecoderSpecificInfo(0x05, AAC-LC=2 -> 0x11)
    const esdsPayload = new Uint8Array([
      0, 0, 0, 0, // FullBox
      0x03, 23, 0, 1, 0,
      0x04, 15, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x05, 2, 0x11, 0x90,
    ]);
    const esds = box("esds", esdsPayload);
    const mp4a = box("mp4a", new Uint8Array(28), esds);
    const aStsd = box("stsd", new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), mp4a);
    traks.push(box("trak", box("mdia", box("minf", box("stbl", aStsd)))));
  }
  return new Uint8Array([...box("ftyp", new Uint8Array(8)), ...box("moov", ...traks)]);
}

function makeHevcInit(): Uint8Array {
  // hvcC: version=1, space=0 tier=L profile=2 (Main10), compat=0x20000000 (bit 2 -> reversed 4), constraints=0xB0, level=90
  const hvcC = box("hvcC", new Uint8Array([1, 0x02, 0x20, 0x00, 0x00, 0x00, 0xb0, 0, 0, 0, 0, 0, 90]));
  const hvc1 = box("hvc1", new Uint8Array(78), hvcC);
  const stsd = box("stsd", new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), hvc1);
  const trak = box("trak", box("mdia", box("minf", box("stbl", stsd))));
  return new Uint8Array([...box("ftyp", new Uint8Array(8)), ...box("moov", trak)]);
}

function makeMediaFrag(): Uint8Array {
  return new Uint8Array([...box("moof", new Uint8Array(16)), ...box("mdat", new Uint8Array(32))]);
}

function makeRanges(list: Array<[number, number]>): TimeRanges {
  return {
    length: list.length,
    start: (i: number) => list[i]![0],
    end: (i: number) => list[i]![1],
  };
}

class FakeSourceBuffer extends EventTarget {
  updating = false;
  buffered: TimeRanges = makeRanges([]);
  appended: Uint8Array[] = [];
  removed: Array<[number, number]> = [];
  aborted = 0;
  private rangeStep = 0;

  constructor(private nextRanges: Array<Array<[number, number]>>) {
    super();
  }

  appendBuffer(data: BufferSource) {
    const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data as ArrayBuffer);
    this.appended.push(bytes);
    this.updating = true;
    queueMicrotask(() => {
      const next = this.nextRanges[Math.min(this.rangeStep++, this.nextRanges.length - 1)];
      if (next) this.buffered = makeRanges(next);
      this.updating = false;
      this.dispatchEvent(new Event("updateend"));
    });
  }

  remove(start: number, end: number) {
    this.removed.push([start, end]);
    this.updating = true;
    queueMicrotask(() => {
      this.updating = false;
      this.dispatchEvent(new Event("updateend"));
    });
  }

  abort() {
    this.aborted++;
  }
}

class FakeMediaSource extends EventTarget {
  static supported = new Set<string>();
  static instances: FakeMediaSource[] = [];
  static nextRanges: Array<Array<[number, number]>> = [[], [[4, 8]]];
  static isTypeSupported(mime: string) {
    return FakeMediaSource.supported.has(mime);
  }
  readyState: "closed" | "open" | "ended" = "closed";
  duration = NaN;
  buffers: FakeSourceBuffer[] = [];

  constructor() {
    super();
    FakeMediaSource.instances.push(this);
  }

  addSourceBuffer(_mime: string) {
    const sb = new FakeSourceBuffer(FakeMediaSource.nextRanges);
    this.buffers.push(sb);
    return sb as unknown as SourceBuffer;
  }

  endOfStream() {
    this.readyState = "ended";
  }

  open() {
    this.readyState = "open";
    this.dispatchEvent(new Event("sourceopen"));
  }
}

function makeStreamResponse(chunks: Uint8Array[], opts: { keepOpen?: boolean; status?: number } = {}) {
  const status = opts.status ?? 200;
  let cancelled = false;
  let idx = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]!);
        return;
      }
      if (!opts.keepOpen) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(status === 200 ? body : null, { status }),
    wasCancelled: () => cancelled,
  };
}

describe("fastFileStream", () => {
  const originalUa = navigator.userAgent;

  beforeEach(() => {
    resetFastStreamCache();
    FakeMediaSource.instances = [];
    FakeMediaSource.supported = new Set([
      'video/mp4; codecs="avc1.64001f,mp4a.40.2"',
      'video/mp4; codecs="avc1.64001f"',
      'video/mp4; codecs="hvc1.2.4.L90.B0"',
    ]);
    FakeMediaSource.nextRanges = [[], [[4.0, 8.0]]];
  });

  afterEach(() => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: originalUa });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("enables only on macOS AppleWebKit when MediaSource exists", () => {
    vi.stubGlobal("MediaSource", FakeMediaSource);
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    });
    expect(needsFastPlaybackStream()).toBe(true);

    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
    });
    expect(needsFastPlaybackStream()).toBe(false);

    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    });
    expect(needsFastPlaybackStream()).toBe(false);

    vi.stubGlobal("MediaSource", undefined);
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    });
    expect(needsFastPlaybackStream()).toBe(false);
  });

  it("validates URLs and builds fmp4 stream URLs preserving query tokens", () => {
    expect(canStreamFmp4Url("http://127.0.0.1:4321/api/renders/r1/file?token=abc")).toBe(true);
    expect(canStreamFmp4Url("/api/media/m1/proxy")).toBe(true);
    expect(canStreamFmp4Url("blob:http://127.0.0.1/uuid")).toBe(false);
    expect(canStreamFmp4Url("data:video/mp4;base64,AAA")).toBe(false);
    expect(canStreamFmp4Url("mock://render/1")).toBe(false);
    expect(canStreamFmp4Url(undefined)).toBe(false);

    const built = new URL(fmp4StreamUrl("http://127.0.0.1:4321/api/renders/r1/file?token=secret", 12.3456));
    expect(built.searchParams.get("token")).toBe("secret");
    expect(built.searchParams.get("fmp4")).toBe("1");
    expect(built.searchParams.get("start")).toBe("12.3456");
  });

  it("frames arbitrary chunk boundaries and extracts H.264, HEVC, and AAC codecs", () => {
    const init = makeAvcInit(true);
    const frag = makeMediaFrag();
    const combined = new Uint8Array([...init, ...frag]);

    const framer = new BoxFramer();
    const boxes: Array<{ type: string; bytes: Uint8Array }> = [];
    for (let i = 0; i < combined.length; i += 7) {
      boxes.push(...framer.push(combined.slice(i, i + 7)));
    }
    expect(boxes.map(b => b.type)).toEqual(["ftyp", "moov", "moof", "mdat"]);

    const avc = extractCodecsFromInit(init);
    expect(avc).toEqual({ codecs: ["avc1.64001f", "mp4a.40.2"], hasVideo: true });

    const hevc = extractCodecsFromInit(makeHevcInit());
    expect(hevc).toEqual({ codecs: ["hvc1.2.4.L90.B0"], hasVideo: true });

    vi.stubGlobal("MediaSource", FakeMediaSource);
    expect(resolveSupportedMime(avc.codecs)).toBe('video/mp4; codecs="avc1.64001f,mp4a.40.2"');
  });

  it("assembles a large split media box without recopying its entire prefix on every read", () => {
    const framer = new BoxFramer();
    const payload = Uint8Array.from({ length: 64 * 1024 }, (_, i) => i % 251);
    const extended = box("mdat", new Uint8Array(8), payload);
    const header = new DataView(extended.buffer, extended.byteOffset);
    header.setUint32(0, 1);
    header.setBigUint64(8, BigInt(extended.byteLength));
    const next = box("moof");
    const input = new Uint8Array([...extended, ...next]);
    const boxes: ReturnType<BoxFramer["push"]> = [];
    const copies = vi.spyOn(Uint8Array.prototype, "set");
    let written = 0;
    try {
      // Both halves of the long header straddle reads. The final read includes the next box.
      for (const [start, end] of [[0, 3], [3, 12], [12, 17]] as const) boxes.push(...framer.push(input.subarray(start, end)));
      for (let i = 17; i < input.length; i += 513) boxes.push(...framer.push(input.subarray(i, i + 513)));
      written = copies.mock.calls.reduce((n, [bytes]) => n + bytes.length, 0);
    } finally { copies.mockRestore(); }
    expect(written).toBeLessThan(input.length * 4);
    expect(boxes.map(b => b.type)).toEqual(["mdat", "moof"]);
    expect(Buffer.from(boxes[0]!.bytes).equals(extended)).toBe(true);
    expect(boxes[1]!.bytes).toEqual(next);
  });

  it("engages MSE on >2× playback on macOS WebKit, skips <=2×, aborts on pause, and restores direct on 1× resume", async () => {
    vi.stubGlobal("MediaSource", FakeMediaSource);
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    });

    const init = makeAvcInit(true);
    const frag = makeMediaFrag();
    const stream1 = makeStreamResponse([new Uint8Array([...init, ...frag])], { keepOpen: true });
    const fetchMock = vi.fn().mockResolvedValue(stream1.response);
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:http://127.0.0.1/fast-1");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const video = document.createElement("video");
    let paused = false;
    let currentSrc = "http://127.0.0.1:4321/api/renders/r1/file?token=t1";
    let swappingDuringSrcChange = false;
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
    Object.defineProperty(video, "videoWidth", { configurable: true, get: () => 960 });
    Object.defineProperty(video, "duration", { configurable: true, get: () => 60 });
    Object.defineProperty(video, "src", {
      configurable: true,
      get: () => currentSrc,
      set: (value: string) => {
        swappingDuringSrcChange = isFastStreamSwapping(video);
        currentSrc = value;
        if (value.startsWith("blob:")) {
          queueMicrotask(() => FakeMediaSource.instances.at(-1)?.open());
        } else {
          queueMicrotask(() => video.dispatchEvent(new Event("loadedmetadata")));
        }
      },
    });
    const playSpy = vi.spyOn(video, "play").mockImplementation(async () => { paused = false; });
    vi.spyOn(video, "pause").mockImplementation(() => { paused = true; });

    video.currentTime = 5.0;
    video.playbackRate = 2.0;
    const detach = attachFastFileStream(video, currentSrc);

    // At 2.0×, direct playback stays untouched (no fMP4 fetch).
    video.dispatchEvent(new Event("play"));
    video.dispatchEvent(new Event("ratechange"));
    await new Promise(r => setTimeout(r, 10));
    expect(fetchMock).not.toHaveBeenCalled();

    // Stepping to 2.25× engages MSE while guarding src swap.
    video.playbackRate = 2.25;
    video.dispatchEvent(new Event("ratechange"));
    await vi.waitFor(() => expect(currentSrc).toBe("blob:http://127.0.0.1/fast-1"));
    expect(swappingDuringSrcChange).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("fmp4=1");
    expect(String(fetchMock.mock.calls[0]![0])).toContain("token=t1");
    await vi.waitFor(() => expect(playSpy).toHaveBeenCalled());
    expect(video.playbackRate).toBe(2.25);
    expect(isFastStreamSwapping(video)).toBe(false);

    // Slowing back to 2× mid-playback stays in MSE (no reload hitch).
    video.playbackRate = 2.0;
    video.dispatchEvent(new Event("ratechange"));
    expect(currentSrc).toBe("blob:http://127.0.0.1/fast-1");

    // Pausing cancels the active server stream immediately while keeping MSE frame visible.
    paused = true;
    notifyFastStreamPause(video);
    video.dispatchEvent(new Event("pause"));
    await vi.waitFor(() => expect(stream1.wasCancelled()).toBe(true));
    expect(currentSrc).toBe("blob:http://127.0.0.1/fast-1");

    // Starting a scrub while paused at 1× restores direct file URL for native local scrubbing.
    video.playbackRate = 1.0;
    notifyFastStreamScrubStart(video);
    await vi.waitFor(() => expect(currentSrc).toBe("http://127.0.0.1:4321/api/renders/r1/file?token=t1"));
    expect(revokeSpy).toHaveBeenCalledWith("blob:http://127.0.0.1/fast-1");

    notifyFastStreamSourceChange(video, undefined);
    detach();
  });

  it("remembers HTTP 415 unsupported sources and leaves direct playback untouched", async () => {
    vi.stubGlobal("MediaSource", FakeMediaSource);
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    });

    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 415 }));
    vi.stubGlobal("fetch", fetchMock);

    const video = document.createElement("video");
    const direct = "http://127.0.0.1:4321/api/media/m_prores/file";
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
    Object.defineProperty(video, "videoWidth", { configurable: true, get: () => 1920 });
    Object.defineProperty(video, "duration", { configurable: true, get: () => 30 });
    video.src = direct;
    video.playbackRate = 2.5;

    const detach = attachFastFileStream(video, direct);
    video.dispatchEvent(new Event("play"));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise(r => setTimeout(r, 10));

    // Subsequent ratechange does not retry the unsupported URL.
    video.playbackRate = 3.0;
    video.dispatchEvent(new Event("ratechange"));
    await new Promise(r => setTimeout(r, 10));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(video.src).toBe(direct);

    detach();
  });

  function swappingVideo(onSwap?: (video: HTMLVideoElement) => void, previewFetch?: ReturnType<typeof vi.fn>, directResult = "loadedmetadata") {
    vi.stubGlobal("MediaSource", FakeMediaSource);
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    });

    const init = makeAvcInit(true);
    const frag = makeMediaFrag();
    const s1 = makeStreamResponse([new Uint8Array([...init, ...frag])], { keepOpen: true });
    const s2 = makeStreamResponse([new Uint8Array([...init, ...frag])], { keepOpen: false });
    const fetchMock = previewFetch ?? vi.fn()
      .mockResolvedValueOnce(s1.response)
      .mockResolvedValueOnce(s2.response);
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:http://127.0.0.1/stream-${FakeMediaSource.instances.length}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const video = document.createElement("video");
    const direct = "http://127.0.0.1:4321/api/renders/r1/file";
    let currentSrc = direct;
    let paused = !!previewFetch;
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
    Object.defineProperty(video, "videoWidth", { configurable: true, get: () => 960 });
    Object.defineProperty(video, "duration", { configurable: true, get: () => 20 });
    Object.defineProperty(video, "src", {
      configurable: true,
      get: () => currentSrc,
      set: (value: string) => {
        currentSrc = value;
        if (previewFetch) { paused = true; video.currentTime = 0; }
        if (value.startsWith("blob:")) {
          const ms = FakeMediaSource.instances.at(-1)!;
          onSwap?.(video);
          queueMicrotask(() => ms.open());
        } else queueMicrotask(() => video.dispatchEvent(new Event(directResult)));
      },
    });
    const play = vi.spyOn(video, "play").mockImplementation(async () => { paused = false; });
    vi.spyOn(video, "pause").mockImplementation(() => { paused = true; });

    video.currentTime = 5;
    const detach = attachFastFileStream(video, direct, false, !!previewFetch);
    player.attach(video);
    if (!previewFetch) video.playbackRate = 2.5;
    return { video, direct, fetchMock, initial: s1.response, play, close() { player.detach(); detach(); } };
  }

  function previewResponse(next = "end") {
    return new Response(Uint8Array.of(...makeAvcInit(), ...makeMediaFrag()), { headers: { "X-Scarlet-Next-Start": next } });
  }

  const settle = () => new Promise(resolve => setTimeout(resolve, 0));

  it("prepares a paused file at its saved clock and keeps one decoder through scrubs and rate changes", async () => {
    FakeMediaSource.nextRanges = [[[4, 20]]];
    const { video, direct, fetchMock, play, close } = swappingVideo(undefined, vi.fn().mockResolvedValueOnce(previewResponse()));
    try {
      await settle();
      expect(isPreparedPreview(video, direct)).toBe(true);
      expect(isPreparedPreview(video, direct + "-other")).toBe(false);
      expect(video.currentTime).toBe(5);
      expect(video.paused).toBe(true);
      expect(play).not.toHaveBeenCalled();
      notifyFastStreamScrubStart(video);
      for (const rate of [4, 1]) {
        video.playbackRate = rate;
        video.dispatchEvent(new Event("ratechange"));
        await video.play();
        video.dispatchEvent(new Event("play"));
        video.pause();
        video.dispatchEvent(new Event("pause"));
      }
      expect(isPreparedPreview(video)).toBe(true);
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally { close(); }
  });

  it.each(["resume", "pause", "seek"] as const)("restarts a playing preview from the file's first audio packet after a scrub to zero (%s)", async action => {
    FakeMediaSource.nextRanges = [[[0, 20]]];
    const { video, play, direct, close } = swappingVideo(undefined, vi.fn().mockResolvedValueOnce(previewResponse()));
    try {
      await settle();
      video.playbackRate = 1.5;
      player.play();
      play.mockClear();
      const drag = new AbortController();
      const release = pauseForScrub(drag.signal);
      player.seek(1.4, true);
      player.seek(0, true);
      video.dispatchEvent(new Event("seeked")); // The preview already has the whole video buffered.
      expect(isPreparedPreview(video)).toBe(true);
      drag.abort();
      release();
      expect(video.src).toBe(direct);
      expect(player.isPlaying()).toBe(true);
      expect(play).not.toHaveBeenCalled();
      if (action === "pause") player.pause();
      if (action === "seek") player.seek(7);
      await settle();
      expect(video.currentTime).toBe(action === "seek" ? 7 : 0);
      expect(video.playbackRate).toBe(1.5);
      expect(play).toHaveBeenCalledTimes(action === "pause" ? 0 : 1);
      expect(video.paused).toBe(action === "pause");
      expect(isFastStreamSwapping(video)).toBe(false);
    } finally { close(); }
  });

  it.each([false, true])("clears Playing after a refused restart unless a newer play took over (retry %s)", async retry => {
    FakeMediaSource.nextRanges = [[[0, 20]]];
    const { play, close } = swappingVideo(undefined, vi.fn().mockResolvedValueOnce(previewResponse()));
    try {
      await settle();
      player.play();
      const drag = new AbortController();
      const release = pauseForScrub(drag.signal);
      player.seek(0, true);
      drag.abort();
      let refuse!: (error: Error) => void;
      play.mockImplementationOnce(() => new Promise<void>((_, reject) => { refuse = reject; }));
      release();
      await settle();
      expect(usePlayerStore.getState().playing).toBe(true);
      if (retry) player.play();
      refuse(new Error("Playback refused"));
      await settle();
      expect(player.isPlaying()).toBe(retry);
      expect(usePlayerStore.getState().playing).toBe(retry);
    } finally { close(); }
  });

  it.each([
    { paused: true, at: 0, rate: 1 },
    { paused: false, at: 0.1, rate: 1 },
    { paused: false, at: 0, rate: 4 },
  ])("keeps the prepared decoder for other scrub releases ($paused, $at, $rate)", async ({ paused, at, rate }) => {
    FakeMediaSource.nextRanges = [[[0, 20]]];
    const { video, close } = swappingVideo(undefined, vi.fn().mockResolvedValueOnce(previewResponse()));
    try {
      await settle();
      video.playbackRate = rate;
      if (!paused) player.play();
      const drag = new AbortController();
      const release = pauseForScrub(drag.signal);
      player.seek(0, true);
      if (at) player.seek(at, true);
      drag.abort();
      release();
      expect(isPreparedPreview(video)).toBe(true);
      expect(video.paused).toBe(paused);
      expect(video.currentTime).toBe(at);
      expect(video.playbackRate).toBe(rate);
    } finally { close(); }
  });

  async function seekingPreview() {
    FakeMediaSource.nextRanges = [[[4, 20]]];
    const fixture = swappingVideo(undefined, vi.fn().mockResolvedValueOnce(previewResponse()));
    await settle();
    const { video } = fixture;
    let seeking = true;
    Object.defineProperty(video, "seeking", { get: () => seeking });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    player.seek(8);
    player.play();
    return {
      ...fixture,
      land() { seeking = false; video.dispatchEvent(new Event("seeked")); },
      close() { vi.useRealTimers(); fixture.close(); },
    };
  }

  it("holds Play until a prepared seek lands and starts only once", async () => {
    const { play, land, close } = await seekingPreview();
    try {
      expect(player.isPlaying()).toBe(true);
      expect(play).not.toHaveBeenCalled();
      land();
      expect(play).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(500);
      expect(play).toHaveBeenCalledOnce();
    } finally { close(); }
  });

  it("starts a prepared seek after a short wait if WebKit omits seeked", async () => {
    const { play, land, close } = await seekingPreview();
    try {
      vi.advanceTimersByTime(100);
      expect(play).not.toHaveBeenCalled();
      vi.advanceTimersByTime(150);
      expect(play).toHaveBeenCalledOnce();
      land();
      expect(play).toHaveBeenCalledOnce();
    } finally { close(); }
  });

  it("ignores the old timeout and a queued seeked event while the newer click is still seeking", async () => {
    const { video, play, land, close } = await seekingPreview();
    try {
      vi.advanceTimersByTime(120);
      player.seek(15);
      vi.advanceTimersByTime(80);
      expect(play).not.toHaveBeenCalled();
      video.dispatchEvent(new Event("seeked"));
      expect(play).not.toHaveBeenCalled();
      land();
      expect(video.currentTime).toBe(15);
      expect(play).toHaveBeenCalledOnce();
    } finally { close(); }
  });

  it.each([true, false])("repairs a completed seek that reset the clock to the previous click (play %s)", async resume => {
    const { video, play, land, close } = await seekingPreview();
    try {
      player.seek(15);
      if (!resume) player.pause();
      // WebKit can actually restore the earlier clock and clear seeking before
      // dispatching that seek's completion. A check of seeking alone misses it.
      video.currentTime = 8;
      land();
      expect(video.currentTime).toBe(15);
      expect(play).not.toHaveBeenCalled();
      land();
      expect(play).toHaveBeenCalledTimes(resume ? 1 : 0);
      video.currentTime = 16;
      video.dispatchEvent(new Event("timeupdate"));
      expect(video.currentTime).toBe(16);
    } finally { close(); }
  });

  it("cancels both deferred starts when paused during a prepared seek", async () => {
    const { play, land, close } = await seekingPreview();
    try {
      player.pause();
      land();
      vi.advanceTimersByTime(500);
      expect(play).not.toHaveBeenCalled();
      expect(player.isPlaying()).toBe(false);
    } finally { close(); }
  });

  it.each([false, true])("keeps the last click and play intent while opening a preview (play %s)", async resume => {
    FakeMediaSource.nextRanges = [[[4, 8]], [[17, 20]]];
    const fetch = vi.fn().mockResolvedValueOnce(previewResponse("8")).mockResolvedValueOnce(previewResponse());
    const { video, close } = swappingVideo(() => {
      player.seek(12);
      player.play();
      player.seek(18);
      player.pause();
      if (resume) player.play();
    }, fetch);
    try {
      await settle();
      expect(isPreparedPreview(video)).toBe(true);
      expect(video.currentTime).toBe(18);
      expect(video.paused).toBe(!resume);
      expect(new URL(fetch.mock.calls[1]![0]).searchParams.get("start")).toBe("18");
    } finally { close(); }
  });

  it("leaves direct playback and the fast stream available after preview refusal", async () => {
    const fast = makeStreamResponse([makeAvcInit(), makeMediaFrag()], { keepOpen: true });
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 415 })).mockResolvedValueOnce(fast.response);
    const { video, direct, close } = swappingVideo(undefined, fetch);
    try {
      await settle();
      await video.play();
      video.dispatchEvent(new Event("play"));
      expect(video.src).toBe(direct);
      expect(video.currentTime).toBe(5);
      video.playbackRate = 4;
      video.dispatchEvent(new Event("ratechange"));
      await settle();
      expect(new URL(fetch.mock.calls[1]![0]).searchParams.get("fmp4")).toBe("1");
      expect(video.src).toMatch(/^blob:/);
      expect(video.paused).toBe(false);
    } finally { close(); }
  });

  it("cancels a pending preparation on park and ignores its late response", async () => {
    let finish!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
    const { video, direct, fetchMock, close } = swappingVideo(undefined, fetch);
    try {
      notifyFastStreamParked(video, true);
      expect(fetchMock.mock.calls[0]![1].signal.aborted).toBe(true);
      finish(previewResponse());
      await settle();
      expect(video.src).toBe(direct);
      expect(FakeMediaSource.instances).toHaveLength(0);
    } finally { close(); }
  });

  it("restores the direct file synchronously if parked before sourceopen", async () => {
    let parkedSrc: string | undefined;
    const { video, direct, close } = swappingVideo(v => queueMicrotask(() => {
      notifyFastStreamParked(v, true);
      parkedSrc = v.src;
    }), vi.fn().mockResolvedValueOnce(previewResponse()));
    try {
      await settle();
      expect(parkedSrc).toBe(direct);
      expect(video.src).toBe(direct);
      expect(isFastStreamSwapping(video)).toBe(false);
      expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
    } finally { close(); }
  });

  it.each(["source", "url"])("keeps the direct file usable when creating the media %s throws", async failure => {
    const fast = makeStreamResponse([makeAvcInit(), makeMediaFrag()], { keepOpen: true });
    const fetch = vi.fn().mockResolvedValueOnce(previewResponse()).mockResolvedValueOnce(fast.response);
    const { video, direct, close } = swappingVideo(undefined, fetch);
    try {
      if (failure === "source") vi.stubGlobal("MediaSource", class extends FakeMediaSource {
        constructor() { super(); throw Error("Unavailable"); }
      });
      else vi.mocked(URL.createObjectURL).mockImplementationOnce(() => { throw Error("Unavailable"); });
      await settle();
      expect(video.src).toBe(direct);
      expect(video.currentTime).toBe(5);
      expect(isFastStreamSwapping(video)).toBe(false);
      vi.stubGlobal("MediaSource", FakeMediaSource);
      video.playbackRate = 3;
      await video.play();
      video.dispatchEvent(new Event("play"));
      await settle();
      expect(video.src).toMatch(/^blob:/);
    } finally { close(); }
  });

  it("handles an error before sourceopen, then lets the player recover a failed direct file", async () => {
    const { video, direct, play, close } = swappingVideo(v => {
      player.play();
      v.dispatchEvent(new Event("error"));
    }, vi.fn().mockResolvedValueOnce(previewResponse()), "error");
    const errors: string[] = [];
    video.addEventListener("error", () => { if (!isFastStreamSwapping(video)) errors.push(video.src); });
    try {
      await settle();
      expect(errors).toEqual([direct]);
      expect(isFastStreamSwapping(video)).toBe(false);
      expect(play).not.toHaveBeenCalled();
    } finally { close(); }
  });

  it.each([false, true])("preserves play intent if the decoder stops before its error (explicit pause %s)", async pause => {
    FakeMediaSource.nextRanges = [[[4, 20]]];
    const { video, direct, close } = swappingVideo(undefined, vi.fn().mockResolvedValueOnce(previewResponse()));
    try {
      await settle();
      await video.play();
      video.dispatchEvent(new Event("play"));
      video.currentTime = 13;
      video.dispatchEvent(new Event("timeupdate"));
      Object.defineProperty(video, "error", { configurable: true, value: { code: 3 } });
      // The failed decoder can reset its time even while metadata is still available.
      video.currentTime = 0;
      video.dispatchEvent(new Event("timeupdate"));
      video.pause();
      video.dispatchEvent(new Event("pause"));
      if (pause) player.pause();
      video.dispatchEvent(new Event("error"));
      Object.defineProperty(video, "error", { value: null });
      await settle();
      expect(video.src).toBe(direct);
      expect(video.currentTime).toBe(13);
      expect(video.paused).toBe(pause);
    } finally { close(); }
  });

  it("only resumes once if the first buffer update immediately restores the direct file", async () => {
    FakeMediaSource.nextRanges = [[[4, 20]]];
    vi.spyOn(FakeMediaSource.prototype, "endOfStream").mockImplementationOnce(() => { throw Error("Detached"); });
    const { video, direct, play, close } = swappingVideo(() => player.play(), vi.fn().mockResolvedValueOnce(previewResponse()));
    try {
      await settle();
      expect(video.src).toBe(direct);
      expect(video.currentTime).toBe(5);
      expect(play).toHaveBeenCalledOnce();
      expect(video.paused).toBe(false);
    } finally { close(); }
  });

  it("does not let a cancelled append tear down a replacement preview", async () => {
    FakeMediaSource.nextRanges = [[[0, 20]]];
    vi.spyOn(FakeSourceBuffer.prototype, "appendBuffer").mockImplementationOnce(function (this: FakeSourceBuffer) { this.updating = true; });
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(previewResponse()));
    const { video, direct, close } = swappingVideo(undefined, fetch);
    try {
      await settle();
      const old = FakeMediaSource.instances[0]!.buffers[0]!;
      const replacement = direct + "-other";
      video.src = replacement;
      notifyFastStreamSourceChange(video, replacement);
      await settle();
      video.dispatchEvent(new Event("loadeddata"));
      await settle();
      expect(isPreparedPreview(video, replacement)).toBe(true);
      old.updating = false;
      old.dispatchEvent(new Event("updateend"));
      await settle();
      expect(isPreparedPreview(video, replacement)).toBe(true);
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(video.src);
    } finally { close(); }
  });

  it("resumes the direct file at the requested clock and speed when a distant preview read fails", async () => {
    FakeMediaSource.nextRanges = [[[4, 8]]];
    const fetch = vi.fn().mockResolvedValueOnce(previewResponse("8")).mockResolvedValueOnce(new Response(null, { status: 503 }));
    const { video, direct, close } = swappingVideo(undefined, fetch);
    try {
      await settle();
      video.playbackRate = 1.5;
      await video.play();
      player.seek(14);
      video.dispatchEvent(new Event("seeking"));
      await settle();
      expect(video.src).toBe(direct);
      expect(video.currentTime).toBe(14);
      expect(video.playbackRate).toBe(1.5);
      expect(video.paused).toBe(false);
    } finally { close(); }
  });

  it.each([false, true])("uses the newest seek and play intent on buffer failure (play %s)", async resume => {
    FakeMediaSource.nextRanges = [[[4, 20]]];
    const { video, direct, close } = swappingVideo(undefined, vi.fn().mockResolvedValueOnce(previewResponse()));
    try {
      await settle();
      if (!resume) player.play();
      FakeMediaSource.instances[0]!.buffers[0]!.dispatchEvent(new Event("error"));
      expect(isFastStreamSwapping(video)).toBe(true);
      player.seek(13);
      if (resume) player.play();
      else player.pause();
      await settle();
      expect(video.src).toBe(direct);
      expect(video.currentTime).toBe(13);
      expect(video.paused).toBe(!resume);
      expect(isFastStreamSwapping(video)).toBe(false);
    } finally { close(); }
  });

  it("preserves an explicit seek made during the direct-to-MSE swap", async () => {
    const { video, fetchMock, close } = swappingVideo(() => player.seek(18));
    try {
      video.dispatchEvent(new Event("play"));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(String(fetchMock.mock.calls[1]![0])).toContain("start=18.0000");
      expect(video.currentTime).toBe(18);
    } finally { close(); }
  });

  it("accepts seeks and a pause while the new stream is still starting playback", async () => {
    const { video, play, fetchMock, close } = swappingVideo();
    let finish!: () => void;
    play.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    try {
      video.dispatchEvent(new Event("play"));
      await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
      player.seek(18);
      expect(video.currentTime).toBe(18);
      video.dispatchEvent(new Event("seeking"));
      await vi.waitFor(() => expect(String(fetchMock.mock.calls[1]?.[0])).toContain("start=18.0000"));
      player.pause();
      finish();
      await Promise.resolve();
      expect(video.paused).toBe(true);
      expect(play).toHaveBeenCalledOnce();
    } finally { finish(); close(); }
  });

  it("keeps reading the first short fragment through delayed source events", async () => {
    FakeMediaSource.nextRanges = [[], [[4, 5.1]]];
    const { video, play, fetchMock, close } = swappingVideo();
    try {
      video.dispatchEvent(new Event("play"));
      await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
      // The old file paused when its URL changed. The new stream sought to its starting point.
      video.dispatchEvent(new Event("pause"));
      video.dispatchEvent(new Event("seeking"));
      video.dispatchEvent(new Event("timeupdate"));
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally { close(); }
  });

  it.each([false, true])("finishes opening the first fragment before acting on Pause (resume=%s)", async resume => {
    let abortedDuringSwap: boolean | undefined;
    const { video, fetchMock, play, close } = swappingVideo(() => {
      player.pause();
      abortedDuringSwap = fetchMock.mock.calls[0]![1].signal.aborted;
      if (resume) player.play();
    });
    try {
      video.dispatchEvent(new Event("play"));
      await vi.waitFor(() => expect(FakeMediaSource.instances[0]?.buffers[0]?.appended).toHaveLength(2));
      expect(abortedDuringSwap).toBe(false);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0]![1].signal.aborted).toBe(!resume);
      expect(video.paused).toBe(!resume);
      expect(play).toHaveBeenCalledTimes(resume ? 1 : 0);
    } finally { close(); }
  });

  it("falls back at the playhead instead of repeatedly reading a failed stream", async () => {
    const { video, initial, direct, play, close } = swappingVideo();
    const body = initial.body!;
    const reader = body.getReader();
    vi.spyOn(body, "getReader").mockReturnValue(reader);
    const first = reader.read.bind(reader);
    // Block any third read so a regression fails the assertion without starving the test runner.
    const read = vi.spyOn(reader, "read").mockImplementationOnce(first)
      .mockRejectedValueOnce(Error("stream lost")).mockImplementation(() => new Promise(() => {}));
    try {
      video.dispatchEvent(new Event("play"));
      await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(1));
      expect(read).toHaveBeenCalledTimes(2);
      expect(video.src).toBe(direct);
      expect(video.currentTime).toBe(5);
      expect(play).toHaveBeenCalledTimes(2);
    } finally { close(); }
  });

  it.each(["seek", "resume"])("keeps an outstanding %s request until a newer seek supersedes it", async action => {
    const { video, initial, fetchMock, play, close } = swappingVideo();
    fetchMock.mockReset().mockResolvedValueOnce(initial).mockImplementation(() => new Promise(() => {}));
    try {
      video.dispatchEvent(new Event("play"));
      await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
      if (action === "seek") {
        player.seek(18);
        video.dispatchEvent(new Event("seeking"));
      } else {
        player.pause();
        player.play();
      }
      video.dispatchEvent(new Event("playing"));
      video.dispatchEvent(new Event("timeupdate"));
      video.dispatchEvent(new Event("playing"));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const pending = fetchMock.mock.calls[1]!;
      expect(String(pending[0])).toContain(action === "seek" ? "start=18.0000" : "start=7.9000");
      expect(pending[1].signal.aborted).toBe(false);
      player.seek(14);
      video.dispatchEvent(new Event("seeking"));
      expect(pending[1].signal.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(String(fetchMock.mock.calls[2]![0])).toContain("start=14.0000");
    } finally { close(); }
  });

  it("cancels a distant fetch when the editor jumps back into buffered video", async () => {
    FakeMediaSource.nextRanges = [[], [[0, 15]]];
    const { video, initial, fetchMock, play, close } = swappingVideo();
    let reject!: (error: Error) => void;
    fetchMock.mockReset().mockResolvedValueOnce(initial)
      .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    try {
      video.dispatchEvent(new Event("play"));
      await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
      player.seek(18);
      video.dispatchEvent(new Event("seeking"));
      player.seek(1);
      video.dispatchEvent(new Event("seeking"));
      const aborted = fetchMock.mock.calls[1]![1].signal.aborted;
      reject(Error("old seek canceled"));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(aborted).toBe(true);
      expect(video.src).toMatch(/^blob:/);
      expect(video.currentTime).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally { close(); }
  });

  it("returns to the file if the resumed stream cannot supply another fragment", async () => {
    const { video, direct, initial, fetchMock, play, close } = swappingVideo();
    fetchMock.mockReset().mockResolvedValueOnce(initial).mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementation(() => new Promise(() => {}));
    try {
      video.dispatchEvent(new Event("play"));
      await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
      player.pause();
      player.play();
      video.dispatchEvent(new Event("playing"));
      await vi.waitFor(() => expect(video.src).toBe(direct));
      expect(video.currentTime).toBe(5);
      expect(video.paused).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally { close(); }
  });

  it("keeps the latest seek and pause when opening the stream fails", async () => {
    vi.spyOn(FakeMediaSource.prototype, "addSourceBuffer").mockImplementationOnce(() => { throw Error("unsupported"); });
    const { video, direct, play, close } = swappingVideo(() => {
      player.seek(12);
      player.seek(17);
      player.pause();
    });
    try {
      video.dispatchEvent(new Event("play"));
      await vi.waitFor(() => expect(FakeMediaSource.instances).toHaveLength(1));
      await vi.waitFor(() => expect(isFastStreamSwapping(video)).toBe(false));
      expect(video.src).toBe(direct);
      expect(video.currentTime).toBe(17);
      expect(video.paused).toBe(true);
      expect(play).not.toHaveBeenCalled();
    } finally { close(); }
  });

  it("synchronously restores the direct URL when a live MSE video becomes parked", async () => {
    vi.stubGlobal("MediaSource", FakeMediaSource);
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    });

    const init = makeAvcInit(true);
    const frag = makeMediaFrag();
    const s1 = makeStreamResponse([new Uint8Array([...init, ...frag])], { keepOpen: true });
    const fetchMock = vi.fn().mockResolvedValue(s1.response);
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:http://127.0.0.1/fast-park");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const video = document.createElement("video");
    const direct = "http://127.0.0.1:4321/api/renders/r_park/file";
    let currentSrc = direct;
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
    Object.defineProperty(video, "videoWidth", { configurable: true, get: () => 960 });
    Object.defineProperty(video, "duration", { configurable: true, get: () => 30 });
    Object.defineProperty(video, "src", {
      configurable: true,
      get: () => currentSrc,
      set: (value: string) => {
        currentSrc = value;
        if (value.startsWith("blob:")) queueMicrotask(() => FakeMediaSource.instances.at(-1)?.open());
      },
    });
    vi.spyOn(video, "play").mockResolvedValue();

    video.currentTime = 4.0;
    video.playbackRate = 2.25;
    const detach = attachFastFileStream(video, direct, false);
    video.dispatchEvent(new Event("play"));
    await vi.waitFor(() => expect(currentSrc).toBe("blob:http://127.0.0.1/fast-park"));
    await vi.waitFor(() => expect(isFastStreamSwapping(video)).toBe(false));

    // Parking restores the direct URL synchronously before parkVideo seeks it, and blocks re-engaging while parked.
    notifyFastStreamParked(video, true);
    expect(currentSrc).toBe(direct);
    expect(isFastStreamSwapping(video)).toBe(false);
    expect(revokeSpy).toHaveBeenCalledWith("blob:http://127.0.0.1/fast-park");

    video.dispatchEvent(new Event("play"));
    await new Promise(r => setTimeout(r, 10));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    detach();
  });

  it("intercepts media errors during MSE playback and falls back to the direct URL", async () => {
    vi.stubGlobal("MediaSource", FakeMediaSource);
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    });

    const init = makeAvcInit(true);
    const frag = makeMediaFrag();
    const s1 = makeStreamResponse([new Uint8Array([...init, ...frag])], { keepOpen: true });
    const fetchMock = vi.fn().mockResolvedValue(s1.response);
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:http://127.0.0.1/fast-err");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const video = document.createElement("video");
    const direct = "http://127.0.0.1:4321/api/media/m_err/file";
    let currentSrc = direct;
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
    Object.defineProperty(video, "videoWidth", { configurable: true, get: () => 1280 });
    Object.defineProperty(video, "duration", { configurable: true, get: () => 30 });
    Object.defineProperty(video, "src", {
      configurable: true,
      get: () => currentSrc,
      set: (value: string) => {
        currentSrc = value;
        if (value.startsWith("blob:")) queueMicrotask(() => FakeMediaSource.instances.at(-1)?.open());
        else queueMicrotask(() => video.dispatchEvent(new Event("loadedmetadata")));
      },
    });
    const playSpy = vi.spyOn(video, "play").mockResolvedValue();

    const appErrorHandler = vi.fn();
    video.addEventListener("error", appErrorHandler);

    video.currentTime = 5.0;
    video.playbackRate = 2.5;
    const detach = attachFastFileStream(video, direct);
    video.dispatchEvent(new Event("play"));
    await vi.waitFor(() => expect(currentSrc).toBe("blob:http://127.0.0.1/fast-err"));
    await vi.waitFor(() => expect(isFastStreamSwapping(video)).toBe(false));

    // A decode error while on MSE is swallowed by capture-phase recovery and seamlessly restores direct playback.
    video.dispatchEvent(new Event("error"));
    expect(appErrorHandler).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(currentSrc).toBe(direct));
    await vi.waitFor(() => expect(playSpy).toHaveBeenCalledTimes(2));
    // URL is cached as unsupported so the fallback play does not loop back into MSE.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    detach();
  });

  it("restores direct URL on paused unbuffered seek and honors play + rate changes made mid-restore", async () => {
    vi.stubGlobal("MediaSource", FakeMediaSource);
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    });

    const init = makeAvcInit(true);
    const frag = makeMediaFrag();
    const s1 = makeStreamResponse([new Uint8Array([...init, ...frag])], { keepOpen: true });
    const fetchMock = vi.fn().mockResolvedValue(s1.response);
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:http://127.0.0.1/fast-paused");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const video = document.createElement("video");
    const direct = "http://127.0.0.1:4321/api/renders/r_paused/file";
    let currentSrc = direct;
    let paused = false;
    let finishMetadata: (() => void) | null = null;
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
    Object.defineProperty(video, "videoWidth", { configurable: true, get: () => 960 });
    Object.defineProperty(video, "duration", { configurable: true, get: () => 40 });
    Object.defineProperty(video, "src", {
      configurable: true,
      get: () => currentSrc,
      set: (value: string) => {
        currentSrc = value;
        if (value.startsWith("blob:")) {
          queueMicrotask(() => FakeMediaSource.instances.at(-1)?.open());
        } else {
          finishMetadata = () => video.dispatchEvent(new Event("loadedmetadata"));
        }
      },
    });
    const playSpy = vi.spyOn(video, "play").mockImplementation(async () => { paused = false; });

    video.currentTime = 5.0;
    video.playbackRate = 2.25;
    const detach = attachFastFileStream(video, direct);
    video.dispatchEvent(new Event("play"));
    await vi.waitFor(() => expect(currentSrc).toBe("blob:http://127.0.0.1/fast-paused"));
    await vi.waitFor(() => expect(isFastStreamSwapping(video)).toBe(false));

    // Pause and seek outside buffered [4, 8] while still at 2.25×: restores direct URL with no extra fmp4 fetch.
    paused = true;
    notifyFastStreamPause(video);
    video.dispatchEvent(new Event("pause"));
    video.currentTime = 22.0;
    video.dispatchEvent(new Event("seeking"));
    expect(currentSrc).toBe(direct);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(isFastStreamSwapping(video)).toBe(true);

    // User seeks again, presses Play and changes speed before loadedmetadata finishes.
    notifyFastStreamSeek(video, 31);
    video.playbackRate = 1.5;
    video.dispatchEvent(new Event("ratechange"));
    notifyFastStreamPlay(video);
    finishMetadata!();

    await vi.waitFor(() => expect(isFastStreamSwapping(video)).toBe(false));
    await vi.waitFor(() => expect(playSpy).toHaveBeenCalledTimes(2));
    expect(video.playbackRate).toBe(1.5);
    expect(video.currentTime).toBe(31);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    detach();
  });
});
