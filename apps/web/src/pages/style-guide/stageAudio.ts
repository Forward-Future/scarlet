import { useCallback, useEffect, useRef, useState } from "react";
import { dbToLinearGain, findBuiltInStyleSound, synthesizeBuiltInSfxWav, type StyleGuideRecord } from "@scarlet/shared";
import { appLog, errorName } from "../../lib/appLog";
import { IS_MOCK } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";

export interface StyleSoundPlayer {
  playingId: string | null;
  progress: number;
  play(soundKey: string, overrideVolumeDb?: number): void;
  stop(): void;
}

/**
 * Sound effects in a style are stored at their mix level under speech (typically −12 to −16 dB).
 * When auditioned on their own in the Styles preview, lift them so they sit near normal listening
 * level without clipping, while still preserving quieter relative levels (e.g. −24 dB vs −15 dB).
 */
export const STYLE_SOUND_PREVIEW_LIFT_DB = 12;

/** How long the Web Audio output device stays warm after the last interaction with nothing playing. */
const AUDIO_IDLE_MS = 120_000;
const MAX_CACHED_BUFFERS = 32;
// Enough for a full two-minute stereo sound at 48 kHz. Compressed file size
// says little about the space taken by all its decoded Float32 channels.
const MAX_CACHED_PCM_BYTES = 48 * 1024 * 1024;
const pcmBytes = (buffer: AudioBuffer) => buffer.length * buffer.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;

function rememberSound(cache: Map<string, AudioBuffer>, key: string, decoded: AudioBuffer) {
  let room = MAX_CACHED_PCM_BYTES - pcmBytes(decoded);
  if (room < 0) return;
  for (const buffer of cache.values()) room -= pcmBytes(buffer);
  for (const [oldest, buffer] of cache) {
    if (room >= 0 && cache.size < MAX_CACHED_BUFFERS) break;
    cache.delete(oldest);
    room += pcmBytes(buffer);
  }
  cache.set(key, decoded);
}

const mockBlobUrls = new Map<string, string>();

type WebAudioCtor = new () => AudioContext;

export function globalAudioCtor<T>(name: string, webkitName: string, fallback: T | undefined): T | undefined {
  if (typeof window !== "undefined") {
    const w = window as unknown as Record<string, T | undefined>;
    return w[name] ?? w[webkitName];
  }
  return fallback;
}

export function audioContextCtor(): WebAudioCtor | undefined {
  return globalAudioCtor<WebAudioCtor>("AudioContext", "webkitAudioContext", typeof AudioContext !== "undefined" ? AudioContext : undefined);
}

/** Linear gain (0..1) for previewing a style sound; explicit overrides play at the exact requested dB. */
export function previewVolumeGain(volumeDb: number, overrideVolumeDb?: number): number {
  const db = overrideVolumeDb ?? Math.min(0, volumeDb + STYLE_SOUND_PREVIEW_LIFT_DB);
  return Math.min(1, Math.max(0, dbToLinearGain(db)));
}

function resolveBuiltInUrl(slug: string): string | undefined {
  const meta = findBuiltInStyleSound(slug);
  if (!meta) return undefined;
  if (!IS_MOCK) return computerApi().builtInStyleSoundUrl(meta.id);
  let url = mockBlobUrls.get(meta.id);
  if (!url && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    const wav = synthesizeBuiltInSfxWav(meta.id);
    if (wav) {
      url = URL.createObjectURL(new Blob([new Uint8Array(wav)], { type: "audio/wav" }));
      mockBlobUrls.set(meta.id, url);
    }
  }
  return url;
}

interface ResolvedStyleSound {
  url: string;
  volumeDb: number;
  duration?: number;
  builtInId?: string;
}

export function resolveStyleSound(
  guide: StyleGuideRecord | null,
  soundKey: string,
): ResolvedStyleSound | undefined {
  if (soundKey.startsWith("builtin:")) {
    const slug = soundKey.slice("builtin:".length);
    const meta = findBuiltInStyleSound(slug);
    const url = meta ? resolveBuiltInUrl(meta.id) : undefined;
    return meta && url ? { url, volumeDb: meta.defaultVolumeDb, duration: meta.duration, builtInId: meta.id } : undefined;
  }
  const saved = guide?.sounds.find(s => s.id === soundKey);
  if (saved) {
    if (saved.source === "builtin" && saved.builtInId) {
      const meta = findBuiltInStyleSound(saved.builtInId);
      const url = meta ? resolveBuiltInUrl(meta.id) : undefined;
      return meta && url
        ? { url, volumeDb: saved.volumeDb, duration: saved.duration ?? meta.duration, builtInId: meta.id }
        : undefined;
    }
    if (saved.source === "asset" && saved.assetId && guide) {
      return { url: computerApi().styleGuideAssetUrl(guide.id, saved.assetId), volumeDb: saved.volumeDb, duration: saved.duration };
    }
  }
  const directBuiltIn = findBuiltInStyleSound(soundKey);
  if (directBuiltIn) {
    const url = resolveBuiltInUrl(directBuiltIn.id);
    return url
      ? { url, volumeDb: directBuiltIn.defaultVolumeDb, duration: directBuiltIn.duration, builtInId: directBuiltIn.id }
      : undefined;
  }
  return undefined;
}

export function decodeAudioBytes(ctx: BaseAudioContext, raw: ArrayBuffer): Promise<AudioBuffer> {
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

interface WarmContext {
  ctx: AudioContext;
  close(): void;
}

export function useStyleSoundPlayer(guide: StyleGuideRecord | null): StyleSoundPlayer {
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const sourceRef = useRef<{ source: AudioBufferSourceNode; gain: GainNode } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const rafRef = useRef<number | null>(null);
  const seqRef = useRef(0);
  const playingRef = useRef(false);
  const ctxRef = useRef<WarmContext | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bufferCacheRef = useRef<Map<string, AudioBuffer>>(new Map());

  const clearPlayback = useCallback(() => {
    seqRef.current += 1;
    playingRef.current = false;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (sourceRef.current) {
      const { source, gain } = sourceRef.current;
      sourceRef.current = null;
      source.onended = null;
      try { source.stop(); } catch { /* Already stopped. */ }
      try { source.disconnect(); } catch { /* Already disconnected. */ }
      try { gain.disconnect(); } catch { /* Already disconnected. */ }
    }
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = "";
      audioRef.current = null;
    }
  }, []);

  const stop = useCallback(() => {
    clearPlayback();
    setPlayingId(null);
    setProgress(0);
  }, [clearPlayback]);

  const closeContext = useCallback(() => {
    if (idleTimerRef.current !== null) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    bufferCacheRef.current.clear();
    const warm = ctxRef.current;
    ctxRef.current = null;
    warm?.close();
  }, []);

  const scheduleIdleClose = useCallback(() => {
    if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
    idleTimerRef.current = setTimeout(() => {
      idleTimerRef.current = null;
      if (playingRef.current) {
        scheduleIdleClose();
      } else {
        closeContext();
      }
    }, AUDIO_IDLE_MS);
  }, [closeContext]);

  const openContext = useCallback((): { ctx: AudioContext; created: boolean } | null => {
    const Ctor = audioContextCtor();
    if (!Ctor) return null;
    if (ctxRef.current && ctxRef.current.ctx.state !== "closed") {
      scheduleIdleClose();
      return { ctx: ctxRef.current.ctx, created: false };
    }
    let ctx: AudioContext;
    try {
      ctx = new Ctor();
    } catch (err) {
      appLog("playback", "style-sound-context-failed", { error: errorName(err) }, { level: "warn" });
      return null;
    }
    // Keep WebKit's macOS CoreAudio output open while auditioning so short SFX aren't clipped by a cold device.
    let stopClock: (() => void) | undefined;
    try {
      if (typeof ctx.createOscillator === "function" && typeof ctx.createGain === "function") {
        const gain = ctx.createGain();
        gain.gain.value = 0;
        const clock = ctx.createOscillator();
        clock.connect(gain);
        gain.connect(ctx.destination);
        clock.start();
        stopClock = () => {
          try { clock.stop(); } catch { /* Already stopped. */ }
          try { clock.disconnect(); } catch { /* Already disconnected. */ }
          try { gain.disconnect(); } catch { /* Already disconnected. */ }
        };
      }
    } catch {
      // A minimal AudioContext without oscillator support still plays decoded buffers.
    }
    ctxRef.current = {
      ctx,
      close() {
        stopClock?.();
        try { void ctx.close?.().catch(() => undefined); } catch { /* Already closed. */ }
      },
    };
    scheduleIdleClose();
    return { ctx, created: true };
  }, [scheduleIdleClose]);

  const hasSounds = Boolean(guide && (guide.sounds.length > 0 || guide.transitions.some(t => t.soundId)));

  useEffect(() => {
    if (!hasSounds || !audioContextCtor() || typeof window === "undefined") return;
    let warmedAt = -Infinity;
    const warm = () => {
      const now = performance.now();
      if (now - warmedAt < 1000 && ctxRef.current?.ctx.state === "running") return;
      warmedAt = now;
      const opened = openContext();
      if (opened && opened.ctx.state === "suspended") {
        void opened.ctx.resume().catch(() => undefined);
      }
    };
    window.addEventListener("pointerdown", warm, true);
    window.addEventListener("keydown", warm, true);
    return () => {
      window.removeEventListener("pointerdown", warm, true);
      window.removeEventListener("keydown", warm, true);
    };
  }, [hasSounds, openContext]);

  useEffect(() => () => {
    clearPlayback();
    closeContext();
  }, [clearPlayback, closeContext]);

  const playWithAudioElement = useCallback((
    soundKey: string,
    resolved: ResolvedStyleSound,
    gain: number,
    seq: number,
  ) => {
    if (typeof Audio === "undefined") {
      if (seqRef.current === seq) stop();
      return;
    }
    const audio = new Audio(resolved.url);
    audio.volume = gain;
    audioRef.current = audio;
    playingRef.current = true;
    setPlayingId(soundKey);
    setProgress(0);

    const tick = () => {
      if (audioRef.current !== audio || seqRef.current !== seq) return;
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (resolved.duration ?? 0.5);
      setProgress(Math.min(1, Math.max(0, audio.currentTime / dur)));
      if (!audio.paused && !audio.ended) {
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    audio.addEventListener("ended", () => {
      if (audioRef.current === audio && seqRef.current === seq) stop();
    }, { once: true });
    audio.addEventListener("error", () => {
      if (audioRef.current === audio && seqRef.current === seq) {
        appLog("playback", "style-sound-failed", {
          sound: soundKey,
          stage: "element-error",
          code: audio.error?.code,
        }, { level: "warn" });
        stop();
      }
    }, { once: true });

    const p = audio.play();
    if (p && typeof p.catch === "function") {
      p.catch((err) => {
        if (audioRef.current === audio && seqRef.current === seq) {
          appLog("playback", "style-sound-failed", {
            sound: soundKey,
            stage: "element-play",
            error: errorName(err),
          }, { level: "warn" });
          stop();
        }
      });
    }
    rafRef.current = requestAnimationFrame(tick);
  }, [stop]);

  const play = useCallback((soundKey: string, overrideVolumeDb?: number) => {
    clearPlayback();
    const resolved = resolveStyleSound(guide, soundKey);
    if (!resolved) {
      setPlayingId(null);
      setProgress(0);
      return;
    }

    const seq = seqRef.current;
    const gainValue = previewVolumeGain(resolved.volumeDb, overrideVolumeDb);
    const opened = openContext();
    if (!opened) {
      if (typeof Audio === "undefined") {
        setPlayingId(null);
        setProgress(0);
        return;
      }
      playWithAudioElement(soundKey, resolved, gainValue, seq);
      return;
    }

    const { ctx, created } = opened;
    const wasCold = created || ctx.state !== "running";
    // Resume synchronously inside the click gesture so WebKit unlocks audio output immediately.
    let resumePromise: Promise<void>;
    try {
      resumePromise = ctx.state === "suspended" ? ctx.resume() : Promise.resolve();
    } catch (err) {
      resumePromise = Promise.reject(err);
    }
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    abortRef.current = controller;
    playingRef.current = true;
    setPlayingId(soundKey);
    setProgress(0);

    const cacheKey = resolved.builtInId ? `builtin:${resolved.builtInId}` : resolved.url;
    const loadBuffer = async (): Promise<AudioBuffer> => {
      const cache = bufferCacheRef.current;
      const cached = cache.get(cacheKey);
      if (cached) {
        cache.delete(cacheKey);
        cache.set(cacheKey, cached);
        return cached;
      }
      let raw: ArrayBuffer;
      if (resolved.builtInId) {
        const wav = synthesizeBuiltInSfxWav(resolved.builtInId);
        if (!wav) throw new Error("built-in sound unavailable");
        const copy = new Uint8Array(wav.byteLength);
        copy.set(wav);
        raw = copy.buffer;
      } else {
        const res = await fetch(resolved.url, controller ? { signal: controller.signal } : undefined);
        if (seqRef.current !== seq || controller?.signal.aborted) throw new DOMException("Aborted", "AbortError");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        raw = await res.arrayBuffer();
      }
      if (seqRef.current !== seq || controller?.signal.aborted) throw new DOMException("Aborted", "AbortError");
      const decoded = await decodeAudioBytes(ctx, raw);
      if (seqRef.current !== seq || controller?.signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (ctxRef.current?.ctx === ctx) rememberSound(cache, cacheKey, decoded);
      return decoded;
    };

    void Promise.all([resumePromise, loadBuffer()]).then(async ([, buffer]) => {
      if (seqRef.current !== seq) return;
      if (ctx.state === "suspended") await ctx.resume();
      if (seqRef.current !== seq) return;
      if (ctx.state !== "running") throw new Error(`AudioContext ${ctx.state}`);
      if (abortRef.current === controller) abortRef.current = null;

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      const gain = ctx.createGain();
      gain.gain.value = gainValue;
      source.connect(gain);
      gain.connect(ctx.destination);
      sourceRef.current = { source, gain };

      // Give WebKit's audio thread a small scheduling cushion (larger when waking from cold).
      const lead = wasCold ? 0.04 : 0.01;
      const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
      const startTime = now + lead;
      const dur = Number.isFinite(buffer.duration) && buffer.duration > 0 ? buffer.duration : (resolved.duration ?? 0.5);

      source.onended = () => {
        if (seqRef.current === seq) stop();
      };
      source.start(startTime);

      const tick = () => {
        if (seqRef.current !== seq || sourceRef.current?.source !== source) return;
        const elapsed = Math.max(0, (Number.isFinite(ctx.currentTime) ? ctx.currentTime : startTime) - startTime);
        setProgress(Math.min(1, elapsed / dur));
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    }).catch((err) => {
      if (seqRef.current !== seq || controller?.signal.aborted) return;
      appLog("playback", "style-sound-webaudio-fallback", {
        sound: soundKey,
        error: errorName(err),
      }, { level: "warn" });
      playWithAudioElement(soundKey, resolved, gainValue, seq);
    });
  }, [clearPlayback, guide, openContext, playWithAudioElement, stop]);

  return { playingId, progress, play, stop };
}
