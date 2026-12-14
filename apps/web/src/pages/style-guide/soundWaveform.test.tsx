// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { synthesizeBuiltInSfxWav, type StyleGuideRecord } from "@scarlet/shared";
import {
  clearStyleSoundWaveformCache,
  extractWaveformBars,
  extractWavWaveformBars,
  getBuiltInSoundWaveform,
  SOUND_WAVEFORM_BARS,
  useStyleSoundWaveforms,
} from "./soundWaveform";

describe("soundWaveform helpers", () => {
  afterEach(() => {
    clearStyleSoundWaveformCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("extracts normalized bars from multi-channel PCM samples", () => {
    const ch0 = new Float32Array([0, 0, 0.25, 0.25, 1.0, 0.5, 0, 0]);
    const ch1 = new Float32Array([0, 0, 0, 0, 0.2, 0.8, 0.1, 0]);
    const bars = extractWaveformBars([ch0, ch1], 4);
    expect(bars).toHaveLength(4);
    expect(bars[0]).toBe(0);
    expect(bars[1]).toBeGreaterThan(0.3);
    expect(bars[2]).toBe(1);
    expect(bars[3]).toBeGreaterThan(0.1);
    expect(bars[3]).toBeLessThan(bars[1]!);
  });

  it("returns all zeros for silent audio", () => {
    expect(extractWaveformBars([new Float32Array(256)], 8)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("extracts real bars directly from 16-bit PCM WAV bytes without AudioContext", () => {
    const wav = synthesizeBuiltInSfxWav("paper-flip")!;
    const bars = extractWavWaveformBars(wav, SOUND_WAVEFORM_BARS)!;
    expect(bars).toHaveLength(SOUND_WAVEFORM_BARS);
    expect(Math.max(...bars)).toBe(1);
    // Paper flip is front-loaded: early bars peak higher than the tail.
    const earlyMax = Math.max(...bars.slice(0, 12));
    const tailMax = Math.max(...bars.slice(30));
    expect(earlyMax).toBe(1);
    expect(tailMax).toBeLessThan(0.2);
  });

  it("returns null for non-WAV bytes so Web Audio handles compressed formats", () => {
    expect(extractWavWaveformBars(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0]), 16)).toBeNull();
  });

  it("caches built-in sound waveforms synchronously", () => {
    const first = getBuiltInSoundWaveform("marker-swipe");
    const second = getBuiltInSoundWaveform("marker-swipe");
    expect(first).toBeDefined();
    expect(first).toHaveLength(SOUND_WAVEFORM_BARS);
    expect(second).toBe(first);
  });
});

describe("useStyleSoundWaveforms", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    clearStyleSoundWaveformCache();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    clearStyleSoundWaveformCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("resolves built-in sounds immediately and decodes uploaded compressed assets via OfflineAudioContext", async () => {
    const fakeBytes = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0]).buffer;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => fakeBytes,
    });
    vi.stubGlobal("fetch", fetchMock);

    const decodedSamples = new Float32Array(400);
    for (let i = 160; i < 240; i++) decodedSamples[i] = 0.9;
    const decode = vi.fn(async (_raw: ArrayBuffer) => ({
      numberOfChannels: 1,
      getChannelData: () => decodedSamples,
    }));
    class FakeOfflineAudioContext { decodeAudioData = decode; }
    vi.stubGlobal("OfflineAudioContext", FakeOfflineAudioContext);

    const now = "2026-12-02T00:00:00.000Z";
    const guide: StyleGuideRecord = {
      id: "sg_wave",
      name: "wave-test",
      description: "",
      instructions: "",
      isDefault: false,
      assets: [{ id: "ast_mp3", name: "swoosh.mp3", size: 1024, mime: "audio/mpeg", createdAt: now }],
      transitions: [],
      graphics: [],
      sounds: [
        { id: "sfx_builtin", name: "Paper flip", source: "builtin", builtInId: "paper-flip", volumeDb: -15, duration: 0.24, usageRule: "" },
        { id: "sfx_asset", name: "Wipe swoosh", source: "asset", assetId: "ast_mp3", volumeDb: -15, duration: 1.08, usageRule: "" },
      ],
      createdAt: now,
      updatedAt: now,
    };

    let latest: Record<string, readonly number[]> = {};
    function Harness() {
      latest = useStyleSoundWaveforms(guide);
      return null;
    }

    await act(async () => root.render(<Harness />));
    // Built-in resolved synchronously; uploaded MP3 decoded asynchronously via OfflineAudioContext.
    expect(latest.sfx_builtin).toHaveLength(SOUND_WAVEFORM_BARS);
    expect(latest.sfx_asset).toHaveLength(SOUND_WAVEFORM_BARS);
    expect(latest.sfx_asset![0]).toBe(0);
    expect(Math.max(...latest.sfx_asset!.slice(16, 24))).toBe(1);
    expect(latest.sfx_asset![39]).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(decode.mock.calls[0]?.[0]).toBe(fakeBytes);
  });
});
