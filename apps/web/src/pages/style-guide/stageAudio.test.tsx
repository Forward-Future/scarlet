// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StyleGuideRecord, StyleGuideSound } from "@scarlet/shared";
import { api } from "../../lib/client";
import { previewVolumeGain, resolveStyleSound, useStyleSoundPlayer, type StyleSoundPlayer } from "./stageAudio";

const now = "2026-11-24T12:00:00.000Z";
const sound = (s: Partial<StyleGuideSound> & Pick<StyleGuideSound, "id" | "source">): StyleGuideSound =>
  ({ name: s.id, volumeDb: -10, usageRule: "", ...s });
const guide: StyleGuideRecord = {
  id: "sg_main", name: "channel-brand", description: "", instructions: "", isDefault: false, assets: [], transitions: [], graphics: [],
  sounds: [
    sound({ id: "sfx_pop", source: "builtin", builtInId: "subtle-pop", volumeDb: -6 }),
    sound({ id: "sfx_chime", source: "builtin", builtInId: "clean-chime", volumeDb: -8, duration: 2 }),
    sound({ id: "sfx_hit", source: "asset", assetId: "ast_hit", volumeDb: -12, duration: 0.8 }),
    sound({ id: "sfx_lost", source: "builtin", builtInId: "no-such-sound" }),
    sound({ id: "sfx_noasset", source: "asset" }),
  ],
  createdAt: now, updatedAt: now,
};

describe("resolveStyleSound", () => {
  beforeEach(() => {
    vi.spyOn(api, "builtInStyleSoundUrl").mockImplementation(id => `/sounds/${id}`);
    vi.spyOn(api, "styleGuideAssetUrl").mockImplementation((g, a) => `/guides/${g}/assets/${a}`);
  });
  afterEach(() => vi.restoreAllMocks());

  it("finds a starter by its builtin: key at its own mix level", () => {
    expect(resolveStyleSound(null, "builtin:soft-whoosh")).toEqual({ url: "/sounds/soft-whoosh", builtInId: "soft-whoosh", volumeDb: -14, duration: 0.45 });
    expect(resolveStyleSound(null, "builtin:no-such-sound")).toBeUndefined();
  });

  it("plays a saved starter at the level saved in the style, with the starter's length when none was saved", () => {
    const pop = resolveStyleSound(guide, "sfx_pop")!;
    expect(pop.url).toBe("/sounds/subtle-pop");
    expect(pop.volumeDb).toBe(-6);
    expect(pop.duration).toBeGreaterThan(0);
    expect(resolveStyleSound(guide, "sfx_chime")).toEqual({ url: "/sounds/clean-chime", builtInId: "clean-chime", volumeDb: -8, duration: 2 });
  });

  it("plays an uploaded sound from the style's assets", () => {
    expect(resolveStyleSound(guide, "sfx_hit")).toEqual({ url: "/guides/sg_main/assets/ast_hit", volumeDb: -12, duration: 0.8 });
  });

  it("finds a starter by its bare id, and nothing for a key it doesn't know", () => {
    expect(resolveStyleSound(guide, "crisp-tick")?.url).toBe("/sounds/crisp-tick");
    expect(resolveStyleSound(null, "crisp-tick")?.url).toBe("/sounds/crisp-tick");
    expect(resolveStyleSound(guide, "sfx_lost")).toBeUndefined();
    expect(resolveStyleSound(guide, "sfx_noasset")).toBeUndefined();
    expect(resolveStyleSound(guide, "sfx_missing")).toBeUndefined();
    expect(resolveStyleSound(null, "sfx_hit")).toBeUndefined();
  });
});

describe("resolveStyleSound in the sample interview", () => {
  afterEach(() => {
    vi.doUnmock("../../lib/client");
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it("synthesizes each starter once as a local file instead of asking the engine", async () => {
    vi.resetModules();
    vi.doMock("../../lib/client", async original => ({ ...await original<typeof import("../../lib/client")>(), IS_MOCK: true }));
    const created: Blob[] = [];
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: (blob: Blob) => { created.push(blob); return `blob:sound-${created.length}`; },
      revokeObjectURL: () => {},
    }));
    const { resolveStyleSound: resolve } = await import("./stageAudio");
    const { api: mockedApi } = await import("../../lib/client");
    const ask = vi.spyOn(mockedApi, "builtInStyleSoundUrl");
    expect(resolve(null, "builtin:soft-whoosh")?.url).toBe("blob:sound-1");
    expect(resolve(guide, "sfx_pop")?.url).toBe("blob:sound-2");
    // The same starter again reuses its file.
    expect(resolve(null, "soft-whoosh")?.url).toBe("blob:sound-1");
    expect(created.map(b => b.type)).toEqual(["audio/wav", "audio/wav"]);
    expect(created[0]!.size).toBeGreaterThan(44);
    expect(ask).not.toHaveBeenCalled();
  });

  it("has no starter to play where files can't be made", async () => {
    vi.resetModules();
    vi.doMock("../../lib/client", async original => ({ ...await original<typeof import("../../lib/client")>(), IS_MOCK: true }));
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: undefined }));
    const { resolveStyleSound: resolve } = await import("./stageAudio");
    expect(resolve(null, "builtin:soft-whoosh")).toBeUndefined();
    expect(resolve(guide, "sfx_pop")).toBeUndefined();
    expect(resolve(null, "crisp-tick")).toBeUndefined();
  });
});

/** An <audio> element as the player drives it: it plays when asked, and the test says how far it got. */
class FakeAudio extends EventTarget {
  static made: FakeAudio[] = [];
  static refuse = false;
  volume = 1;
  currentTime = 0;
  duration = Number.NaN;
  paused = true;
  ended = false;
  constructor(public src: string) {
    super();
    FakeAudio.made.push(this);
  }
  play() {
    this.paused = false;
    return FakeAudio.refuse ? Promise.reject(new Error("NotAllowedError")) : Promise.resolve();
  }
  pause() { this.paused = true; }
}

describe("useStyleSoundPlayer", () => {
  let root: Root;
  let container: HTMLDivElement;
  let current: StyleSoundPlayer;
  let frames: Map<number, FrameRequestCallback>;
  let nextFrame: number;

  function Probe({ of }: { of: StyleGuideRecord | null }) {
    current = useStyleSoundPlayer(of);
    return null;
  }
  const mount = (of: StyleGuideRecord | null = guide) => act(async () => root.render(<Probe of={of} />));
  /** Runs the frames waiting now. */
  const frame = () => act(async () => {
    const waiting = [...frames.values()];
    frames.clear();
    waiting.forEach(cb => cb(performance.now()));
  });

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    FakeAudio.made = [];
    FakeAudio.refuse = false;
    vi.stubGlobal("Audio", FakeAudio);
    frames = new Map();
    nextFrame = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.set(nextFrame, cb); return nextFrame++; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
    vi.spyOn(api, "builtInStyleSoundUrl").mockImplementation(id => `/sounds/${id}`);
    vi.spyOn(api, "styleGuideAssetUrl").mockImplementation((g, a) => `/guides/${g}/assets/${a}`);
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

  it("plays a sound at an audible preview level and follows its progress until it ends", async () => {
    await mount();
    expect(current.playingId).toBeNull();
    await act(async () => current.play("sfx_hit"));
    const audio = FakeAudio.made[0]!;
    expect(audio.src).toBe("/guides/sg_main/assets/ast_hit");
    expect(audio.volume).toBeCloseTo(previewVolumeGain(-12), 4);
    expect(current.playingId).toBe("sfx_hit");
    expect(current.progress).toBe(0);
    // Until the file says how long it is, the saved length stands in.
    audio.currentTime = 0.4;
    await frame();
    expect(current.progress).toBeCloseTo(0.5);
    audio.duration = 1.6;
    audio.currentTime = 0.8;
    await frame();
    expect(current.progress).toBeCloseTo(0.5);
    audio.currentTime = 4;
    await frame();
    expect(current.progress).toBe(1);
    await act(async () => { audio.ended = true; audio.dispatchEvent(new Event("ended")); });
    expect(current.playingId).toBeNull();
    expect(current.progress).toBe(0);
    expect(audio.src).toBe("");
    expect(audio.paused).toBe(true);
  });

  it("stops following progress once the sound pauses on its own", async () => {
    await mount();
    await act(async () => current.play("builtin:crisp-tick"));
    const audio = FakeAudio.made[0]!;
    audio.paused = true;
    await frame();
    expect(frames.size).toBe(0);
    expect(current.playingId).toBe("builtin:crisp-tick");
  });

  it("plays at the level asked for, kept within full volume", async () => {
    await mount();
    await act(async () => current.play("builtin:soft-whoosh", 6));
    expect(FakeAudio.made[0]!.volume).toBe(1);
    await act(async () => current.play("builtin:soft-whoosh", -100));
    expect(FakeAudio.made[1]!.volume).toBeCloseTo(0.004, 3);
  });

  it("stops the sound playing when another starts, and ignores the first one's late events", async () => {
    await mount();
    await act(async () => current.play("sfx_hit"));
    const first = FakeAudio.made[0]!;
    await act(async () => current.play("sfx_pop"));
    const second = FakeAudio.made[1]!;
    expect(first.paused).toBe(true);
    expect(first.src).toBe("");
    expect(current.playingId).toBe("sfx_pop");
    await act(async () => { first.dispatchEvent(new Event("ended")); first.dispatchEvent(new Event("error")); });
    expect(current.playingId).toBe("sfx_pop");
    expect(second.paused).toBe(false);
  });

  it("stops when the sound can't load or isn't allowed to play", async () => {
    await mount();
    await act(async () => current.play("sfx_hit"));
    await act(async () => { FakeAudio.made[0]!.dispatchEvent(new Event("error")); });
    expect(current.playingId).toBeNull();
    FakeAudio.refuse = true;
    await act(async () => current.play("sfx_pop"));
    expect(current.playingId).toBeNull();
  });

  it("ignores a refusal that comes back after another sound started", async () => {
    await mount();
    let refuse!: () => void;
    const play = vi.spyOn(FakeAudio.prototype, "play").mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(new Error("NotAllowedError")); }));
    await act(async () => current.play("sfx_hit"));
    play.mockRestore();
    await act(async () => current.play("sfx_pop"));
    await act(async () => refuse());
    expect(current.playingId).toBe("sfx_pop");
  });

  it("plays nothing for a sound it can't find, or without audio", async () => {
    await mount();
    await act(async () => current.play("sfx_missing"));
    expect(FakeAudio.made).toHaveLength(0);
    expect(current.playingId).toBeNull();
    vi.stubGlobal("Audio", undefined);
    await act(async () => current.play("sfx_hit"));
    expect(current.playingId).toBeNull();
  });

  it("stops on request and when it goes away", async () => {
    await mount();
    await act(async () => current.play("sfx_hit"));
    await act(async () => current.stop());
    expect(current.playingId).toBeNull();
    expect(frames.size).toBe(0);
    // Stopping with nothing playing is harmless.
    await act(async () => current.stop());
    await act(async () => current.play("sfx_pop"));
    const audio = FakeAudio.made[1]!;
    await act(async () => root.unmount());
    expect(audio.paused).toBe(true);
    expect(frames.size).toBe(0);
    root = createRoot(container);
  });

  it("drops a frame scheduled for a sound that was replaced", async () => {
    await mount();
    await act(async () => current.play("sfx_hit"));
    const stale = [...frames.values()][0]!;
    await act(async () => current.play("sfx_pop"));
    FakeAudio.made[0]!.currentTime = 0.4;
    await act(async () => stale(performance.now()));
    expect(current.progress).toBe(0);
  });
});

describe("previewVolumeGain", () => {
  it("lifts quiet mix levels into an audible standalone preview range while preserving quieter relative levels", () => {
    expect(previewVolumeGain(-15)).toBeCloseTo(0.7079, 3);
    expect(previewVolumeGain(-12)).toBe(1);
    expect(previewVolumeGain(-6)).toBe(1);
    expect(previewVolumeGain(-24)).toBeCloseTo(0.2512, 3);
    expect(previewVolumeGain(-24)).toBeLessThan(previewVolumeGain(-15));
  });

  it("honors explicit override levels directly within 0..1", () => {
    expect(previewVolumeGain(-15, -12)).toBeCloseTo(0.2512, 3);
    expect(previewVolumeGain(-15, 6)).toBe(1);
    expect(previewVolumeGain(-15, -100)).toBeCloseTo(0.004, 3);
  });
});

describe("useStyleSoundPlayer with Web Audio", () => {
  interface MockSource {
    buffer: AudioBuffer | null;
    onended: (() => void) | null;
    startedAt: number | null;
    stopped: boolean;
    connectedTo: unknown;
    connect(dest: unknown): void;
    disconnect(): void;
    start(when?: number): void;
    stop(): void;
  }

  class MockAudioContext {
    static made: MockAudioContext[] = [];
    static initialState: AudioContextState = "suspended";
    static decodeFailure: Error | null = null;
    state: AudioContextState = MockAudioContext.initialState;
    currentTime = 1;
    destination = { kind: "destination" };
    resumed = 0;
    closed = false;
    decoded: ArrayBuffer[] = [];
    gains: Array<{ gain: { value: number }; connectedTo: unknown; disconnected: boolean }> = [];
    oscillators: Array<{ started: boolean; stopped: boolean }> = [];
    sources: MockSource[] = [];

    constructor() {
      MockAudioContext.made.push(this);
    }

    resume() {
      this.resumed += 1;
      this.state = "running";
      return Promise.resolve();
    }

    close() {
      this.closed = true;
      this.state = "closed";
      return Promise.resolve();
    }

    createGain() {
      const node = {
        gain: { value: 1 },
        connectedTo: null as unknown,
        disconnected: false,
        connect(dest: unknown) { node.connectedTo = dest; },
        disconnect() { node.disconnected = true; },
      };
      this.gains.push(node);
      return node as unknown as GainNode;
    }

    createOscillator() {
      const osc = {
        started: false,
        stopped: false,
        connect() {},
        disconnect() {},
        start() { osc.started = true; },
        stop() { osc.stopped = true; },
      };
      this.oscillators.push(osc);
      return osc as unknown as OscillatorNode;
    }

    createBufferSource() {
      const src: MockSource = {
        buffer: null,
        onended: null,
        startedAt: null,
        stopped: false,
        connectedTo: null,
        connect(dest: unknown) { src.connectedTo = dest; },
        disconnect() {},
        start(when = 0) { src.startedAt = when; },
        stop() { src.stopped = true; },
      };
      this.sources.push(src);
      return src as unknown as AudioBufferSourceNode;
    }

    decodeAudioData(raw: ArrayBuffer) {
      this.decoded.push(raw);
      if (MockAudioContext.decodeFailure) return Promise.reject(MockAudioContext.decodeFailure);
      return Promise.resolve({ duration: 0.4, sampleRate: 48_000, length: 19_200, numberOfChannels: 1 } as AudioBuffer);
    }
  }

  let root: Root;
  let container: HTMLDivElement;
  let current: StyleSoundPlayer;
  let frames: Map<number, FrameRequestCallback>;
  let nextFrame: number;

  function Probe({ of }: { of: StyleGuideRecord | null }) {
    current = useStyleSoundPlayer(of);
    return null;
  }
  const mount = (of: StyleGuideRecord | null = guide) => act(async () => root.render(<Probe of={of} />));
  const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const frame = () => act(async () => {
    const waiting = [...frames.values()];
    frames.clear();
    waiting.forEach(cb => cb(performance.now()));
  });

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    FakeAudio.made = [];
    FakeAudio.refuse = false;
    MockAudioContext.made = [];
    MockAudioContext.initialState = "suspended";
    MockAudioContext.decodeFailure = null;
    vi.stubGlobal("Audio", FakeAudio);
    vi.stubGlobal("AudioContext", MockAudioContext);
    frames = new Map();
    nextFrame = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.set(nextFrame, cb); return nextFrame++; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
    vi.spyOn(api, "builtInStyleSoundUrl").mockImplementation(id => `/sounds/${id}`);
    vi.spyOn(api, "styleGuideAssetUrl").mockImplementation((g, a) => `/guides/${g}/assets/${a}`);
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

  it("synthesizes and decodes built-in sounds in memory, caches them, and tracks progress until ended", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const guideWithQuietBuiltIn: StyleGuideRecord = {
      ...guide,
      sounds: [sound({ id: "sfx_flip", source: "builtin", builtInId: "paper-flip", volumeDb: -15, duration: 0.24 })],
    };
    await mount(guideWithQuietBuiltIn);
    await act(async () => current.play("sfx_flip"));
    await flush();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(FakeAudio.made).toHaveLength(0);
    const ctx = MockAudioContext.made[0]!;
    expect(ctx.resumed).toBe(1);
    expect(ctx.decoded).toHaveLength(1);
    expect(ctx.decoded[0]!.byteLength).toBeGreaterThan(44);
    expect(ctx.sources).toHaveLength(1);
    const src = ctx.sources[0]!;
    // Cold context schedules with a 40 ms lead-in so macOS CoreAudio doesn't clip sample 0.
    expect(src.startedAt).toBeCloseTo(1.04, 5);
    // Gains[0] is the silent keepalive oscillator; gains[1] is the sound's preview gain (-15 + 12 = -3 dB).
    expect(ctx.gains[0]!.gain.value).toBe(0);
    expect(ctx.gains[1]!.gain.value).toBeCloseTo(previewVolumeGain(-15), 4);
    expect(current.playingId).toBe("sfx_flip");

    ctx.currentTime = 1.24;
    await frame();
    expect(current.progress).toBeCloseTo(0.5, 4);

    await act(async () => src.onended?.());
    expect(current.playingId).toBeNull();
    expect(current.progress).toBe(0);

    // Repeat play reuses the cached AudioBuffer without re-decoding and uses the shorter warm lead-in.
    ctx.currentTime = 2;
    await act(async () => current.play("sfx_flip"));
    await flush();
    expect(ctx.decoded).toHaveLength(1);
    expect(ctx.sources).toHaveLength(2);
    expect(ctx.sources[1]!.startedAt).toBeCloseTo(2.01, 5);
  });

  it("fetches and caches uploaded sound assets and aborts a stale fetch when another sound starts", async () => {
    let resolveFirst!: (res: Response) => void;
    let firstSignal: AbortSignal | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce((_url, init) => {
        firstSignal = init?.signal ?? undefined;
        return new Promise<Response>(resolve => { resolveFirst = resolve; });
      })
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }));

    await mount();
    await act(async () => current.play("sfx_hit"));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(current.playingId).toBe("sfx_hit");

    // Switching sounds aborts the in-flight request and ignores it if it settles later.
    await act(async () => current.play("sfx_pop"));
    expect(firstSignal?.aborted).toBe(true);
    await flush();
    resolveFirst(new Response(new Uint8Array([9, 9]), { status: 200 }));
    await flush();

    const ctx = MockAudioContext.made[0]!;
    expect(current.playingId).toBe("sfx_pop");
    expect(ctx.sources).toHaveLength(1);

    // Playing the asset now fetches once, decodes once, and hits cache on replay.
    await act(async () => current.play("sfx_hit"));
    await flush();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(ctx.sources).toHaveLength(2);
    expect(ctx.sources[0]!.stopped).toBe(true);

    await act(async () => current.play("sfx_hit"));
    await flush();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(ctx.sources).toHaveLength(3);
  });

  it("keeps recent sounds within the decoded sample budget and plays oversized sounds without caching them", async () => {
    const lengths: Record<string, number> = { a: 60, b: 60, c: 60, surround: 120 };
    const sounds = Object.entries(lengths).map(([id, duration]) => sound({ id, source: "asset", assetId: id, duration }));
    const fetched: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async url => {
      const id = String(url).split("/").at(-1)!;
      fetched.push(id);
      return new Response(Uint8Array.of(lengths[id]!));
    });
    vi.spyOn(MockAudioContext.prototype, "decodeAudioData").mockImplementation(async raw => {
      const duration = new Uint8Array(raw)[0]!;
      return { duration, sampleRate: 48_000, length: duration * 48_000, numberOfChannels: duration === 120 ? 6 : 2 } as AudioBuffer;
    });
    await mount({ ...guide, sounds });
    // Two one-minute stereo clips fit. Playing A again should protect it when C arrives.
    for (const id of ["a", "b", "a", "c", "a", "surround", "surround", "a", "b"]) {
      await act(async () => current.play(id));
      await flush();
      expect(current.playingId).toBe(id);
      expect(MockAudioContext.made[0]!.sources.at(-1)!.buffer!.duration).toBe(lengths[id]!);
    }
    expect(fetched).toEqual(["a", "b", "c", "surround", "surround", "b"]);
  });

  it("warms the AudioContext on pointerdown while the style has sounds and closes it on unmount", async () => {
    await mount();
    expect(MockAudioContext.made).toHaveLength(0);
    await act(async () => { window.dispatchEvent(new Event("pointerdown")); });
    expect(MockAudioContext.made).toHaveLength(1);
    const ctx = MockAudioContext.made[0]!;
    expect(ctx.state).toBe("running");
    expect(ctx.oscillators[0]!.started).toBe(true);

    await act(async () => root.unmount());
    expect(ctx.oscillators[0]!.stopped).toBe(true);
    expect(ctx.closed).toBe(true);
    root = createRoot(container);
  });

  it("falls back to HTMLAudioElement when Web Audio cannot decode the file", async () => {
    MockAudioContext.decodeFailure = new Error("Unsupported codec");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    await mount();
    await act(async () => current.play("sfx_hit"));
    await flush();

    expect(FakeAudio.made).toHaveLength(1);
    expect(FakeAudio.made[0]!.src).toBe("/guides/sg_main/assets/ast_hit");
    expect(FakeAudio.made[0]!.volume).toBeCloseTo(previewVolumeGain(-12), 4);
    expect(current.playingId).toBe("sfx_hit");
  });
});
