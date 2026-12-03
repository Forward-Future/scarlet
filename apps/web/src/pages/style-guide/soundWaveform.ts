import { useEffect, useMemo, useState } from "react";
import { findBuiltInStyleSound, synthesizeBuiltInSfxWav, type StyleGuideRecord } from "@scarlet/shared";
import { computerApi } from "../../lib/computerApi";

/** Number of bars rendered in each Styles sound preview row. */
export const SOUND_WAVEFORM_BARS = 40;

const MAX_CACHED_WAVEFORMS = 64;
const builtInCache = new Map<string, readonly number[]>();
const assetCache = new Map<string, readonly number[]>();

type OfflineAudioCtor = new (numberOfChannels: number, length: number, sampleRate: number) => BaseAudioContext;
type WebAudioCtor = new () => AudioContext;

function normalizePeaks(peaks: Float32Array): number[] {
  let maxPeak = 0;
  for (let i = 0; i < peaks.length; i++) {
    if (peaks[i]! > maxPeak) maxPeak = peaks[i]!;
  }
  if (maxPeak <= 1e-6) return Array.from(peaks, () => 0);
  // Gentle perceptual curve keeps airy tails readable while preserving sharp transient peaks.
  return Array.from(peaks, (p) => (p <= 0 ? 0 : Math.round(Math.pow(p / maxPeak, 0.72) * 1000) / 1000));
}

/** Extract normalized 0..1 waveform bar amplitudes from decoded audio channels. */
export function extractWaveformBars(channels: readonly Float32Array[], count = SOUND_WAVEFORM_BARS): number[] {
  if (count <= 0) return [];
  const first = channels[0];
  if (!first || first.length === 0) return Array.from({ length: count }, () => 0);
  const len = first.length;
  const peaks = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const start = Math.floor((i * len) / count);
    const end = Math.min(len, Math.max(start + 1, Math.floor(((i + 1) * len) / count)));
    let max = 0;
    for (let c = 0; c < channels.length; c++) {
      const ch = channels[c]!;
      const limit = Math.min(end, ch.length);
      for (let j = start; j < limit; j++) {
        const a = Math.abs(ch[j]!);
        if (a > max) max = a;
      }
    }
    peaks[i] = max;
  }
  return normalizePeaks(peaks);
}

function asciiAt(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

/**
 * Extract normalized waveform bars directly from an uncompressed 16-bit PCM or 32-bit float WAV buffer
 * without opening an AudioContext. Returns null for non-WAV or compressed formats.
 */
export function extractWavWaveformBars(bytes: Uint8Array, count = SOUND_WAVEFORM_BARS): number[] | null {
  if (count <= 0 || bytes.byteLength < 44) return null;
  if (asciiAt(bytes, 0) !== "RIFF" || asciiAt(bytes, 8) !== "WAVE") return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let audioFormat = 0;
  let numChannels = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = asciiAt(bytes, offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (body + size > bytes.byteLength) break;
    if (id === "fmt " && size >= 16) {
      audioFormat = view.getUint16(body, true);
      numChannels = view.getUint16(body + 2, true);
      bitsPerSample = view.getUint16(body + 14, true);
    } else if (id === "data") {
      dataOffset = body;
      dataSize = size;
      break;
    }
    offset = body + size + (size & 1);
  }

  const isPcm16 = audioFormat === 1 && bitsPerSample === 16;
  const isFloat32 = audioFormat === 3 && bitsPerSample === 32;
  if ((!isPcm16 && !isFloat32) || numChannels < 1 || dataOffset < 0 || dataSize <= 0) return null;

  const bytesPerSample = bitsPerSample / 8;
  const frameBytes = numChannels * bytesPerSample;
  const totalFrames = Math.floor(dataSize / frameBytes);
  if (totalFrames <= 0) return Array.from({ length: count }, () => 0);

  const peaks = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const start = Math.floor((i * totalFrames) / count);
    const end = Math.min(totalFrames, Math.max(start + 1, Math.floor(((i + 1) * totalFrames) / count)));
    let max = 0;
    for (let f = start; f < end; f++) {
      const framePos = dataOffset + f * frameBytes;
      for (let c = 0; c < numChannels; c++) {
        const pos = framePos + c * bytesPerSample;
        const sample = isPcm16
          ? Math.abs(view.getInt16(pos, true)) / 32768
          : Math.abs(view.getFloat32(pos, true));
        if (Number.isFinite(sample) && sample > max) max = sample;
      }
    }
    peaks[i] = max;
  }
  return normalizePeaks(peaks);
}

/** Resample a coarse fallback envelope (e.g. built-in metadata) to the requested bar count. */
function resampleBars(src: readonly number[], count: number): number[] {
  if (count <= 0) return [];
  if (src.length === 0) return Array.from({ length: count }, () => 0);
  if (src.length === count) return [...src];
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const pos = (i / Math.max(1, count - 1)) * (src.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(src.length - 1, lo + 1);
    const t = pos - lo;
    const v = src[lo]! * (1 - t) + src[hi]! * t;
    out.push(Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000);
  }
  return out;
}

/** Synchronously compute and cache the real waveform bars for a built-in starter sound. */
export function getBuiltInSoundWaveform(builtInId: string): readonly number[] | undefined {
  const meta = findBuiltInStyleSound(builtInId);
  if (!meta) return undefined;
  const cached = builtInCache.get(meta.id);
  if (cached) return cached;
  const wav = synthesizeBuiltInSfxWav(meta.id);
  const bars = (wav && extractWavWaveformBars(wav, SOUND_WAVEFORM_BARS))
    ?? resampleBars(meta.waveform, SOUND_WAVEFORM_BARS);
  builtInCache.set(meta.id, bars);
  return bars;
}

function decodeAudioData(ctx: BaseAudioContext, raw: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (buf: AudioBuffer) => { if (!settled) { settled = true; resolve(buf); } };
    const fail = (err: unknown) => { if (!settled) { settled = true; reject(err); } };
    try {
      const result = ctx.decodeAudioData(raw, ok, fail);
      if (result && typeof result.then === "function") result.then(ok, fail);
    } catch (err) {
      fail(err);
    }
  });
}

function offlineAudioCtor(): OfflineAudioCtor | undefined {
  if (typeof window !== "undefined") {
    const w = window as unknown as { OfflineAudioContext?: OfflineAudioCtor; webkitOfflineAudioContext?: OfflineAudioCtor };
    return w.OfflineAudioContext ?? w.webkitOfflineAudioContext;
  }
  return typeof OfflineAudioContext !== "undefined" ? OfflineAudioContext : undefined;
}

function liveAudioCtor(): WebAudioCtor | undefined {
  if (typeof window !== "undefined") {
    const w = window as unknown as { AudioContext?: WebAudioCtor; webkitAudioContext?: WebAudioCtor };
    return w.AudioContext ?? w.webkitAudioContext;
  }
  return typeof AudioContext !== "undefined" ? AudioContext : undefined;
}

async function decodeBarsFromBytes(raw: ArrayBuffer): Promise<number[] | null> {
  const wavBars = extractWavWaveformBars(new Uint8Array(raw), SOUND_WAVEFORM_BARS);
  if (wavBars) return wavBars;

  const OfflineCtor = offlineAudioCtor();
  if (OfflineCtor) {
    // 128-frame offline context decodes MP3/M4A/OGG without touching macOS CoreAudio output hardware.
    const ctx = new OfflineCtor(1, 128, 48000);
    const buffer = await decodeAudioData(ctx, raw.slice(0));
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
    return extractWaveformBars(channels, SOUND_WAVEFORM_BARS);
  }

  const LiveCtor = liveAudioCtor();
  if (LiveCtor) {
    const ctx = new LiveCtor();
    try {
      const buffer = await decodeAudioData(ctx, raw.slice(0));
      const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
      return extractWaveformBars(channels, SOUND_WAVEFORM_BARS);
    } finally {
      try { void ctx.close?.().catch(() => undefined); } catch { /* Already closed. */ }
    }
  }

  return null;
}

function rememberAssetWaveform(url: string, bars: readonly number[]) {
  if (assetCache.size >= MAX_CACHED_WAVEFORMS) {
    const oldest = assetCache.keys().next().value;
    if (oldest !== undefined) assetCache.delete(oldest);
  }
  assetCache.set(url, bars);
}

/** Clear cached waveforms (intended for tests). */
export function clearStyleSoundWaveformCache() {
  builtInCache.clear();
  assetCache.clear();
}

/**
 * Load real normalized waveform bars for every sound in a style guide.
 * Built-in sounds resolve synchronously from their synthesized PCM; uploaded audio assets
 * decode quietly via OfflineAudioContext and cache in memory by asset URL.
 */
export function useStyleSoundWaveforms(guide: StyleGuideRecord | null): Record<string, readonly number[]> {
  const [loadedAssets, setLoadedAssets] = useState<Record<string, readonly number[]>>({});

  const pendingUrls = useMemo(() => {
    if (!guide) return [] as string[];
    const seen = new Set<string>();
    const list: string[] = [];
    for (const sound of guide.sounds) {
      if (sound.source === "asset" && sound.assetId) {
        const url = computerApi().styleGuideAssetUrl(guide.id, sound.assetId);
        if (!assetCache.has(url) && !seen.has(url)) {
          seen.add(url);
          list.push(url);
        }
      }
    }
    return list;
  }, [guide]);

  const pendingKey = pendingUrls.join("\n");

  useEffect(() => {
    if (!pendingKey || typeof fetch !== "function") return;
    const urls = pendingKey.split("\n");
    let cancelled = false;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;

    const loadAll = async () => {
      // Decode a few files at a time to stay light on memory if a style has many uploaded sounds.
      const queue = [...urls];
      const worker = async () => {
        while (queue.length > 0 && !cancelled) {
          const url = queue.shift()!;
          const cached = assetCache.get(url);
          if (cached) {
            if (!cancelled) setLoadedAssets(prev => (prev[url] === cached ? prev : { ...prev, [url]: cached }));
            continue;
          }
          try {
            const res = await fetch(url, controller ? { signal: controller.signal } : undefined);
            if (cancelled || !res.ok) continue;
            const raw = await res.arrayBuffer();
            if (cancelled) continue;
            const bars = await decodeBarsFromBytes(raw);
            if (!bars || cancelled) continue;
            rememberAssetWaveform(url, bars);
            setLoadedAssets(prev => ({ ...prev, [url]: bars }));
          } catch {
            // Missing or undecodable audio leaves the subtle resting baseline without disrupting playback.
          }
        }
      };
      const concurrency = Math.min(4, queue.length);
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    };

    void loadAll();
    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [pendingKey]);

  return useMemo(() => {
    const out: Record<string, readonly number[]> = {};
    if (!guide) return out;
    for (const sound of guide.sounds) {
      if (sound.source === "builtin" && sound.builtInId) {
        const bars = getBuiltInSoundWaveform(sound.builtInId);
        if (bars) out[sound.id] = bars;
      } else if (sound.source === "asset" && sound.assetId) {
        const url = computerApi().styleGuideAssetUrl(guide.id, sound.assetId);
        const bars = assetCache.get(url) ?? loadedAssets[url];
        if (bars) out[sound.id] = bars;
      }
    }
    return out;
  }, [guide, loadedAssets]);
}
