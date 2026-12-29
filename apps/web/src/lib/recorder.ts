import { useCallback, useEffect, useRef, useState } from "react";
import { appLog, errorName } from "./appLog";

export type RecorderState = "idle" | "requesting" | "recording" | "denied" | "unsupported" | "error";

export interface RecorderResult {
  blob: Blob;
  seconds: number;
  mimeType: string;
  localOnly?: boolean;
  liveText?: RecorderStream["finish"];
  liveConnection?: RecorderStream["connection"];
}

export interface RecorderStream {
  showPreview?(visible: boolean): void;
  connection?(): string | undefined;
  write(chunk: Float32Array): void;
  finish(signal: AbortSignal): Promise<string | undefined>;
  cancel(): void;
}

export type RecorderStreamUpdate = { type: "preview"; text: string } | { type: "interrupted" } | null;
export type StartRecorderStream = (sampleRate: number, onUpdate: (update: RecorderStreamUpdate) => void) => RecorderStream | undefined;

/** How loud the voice is, from 0 for silence to 1 for clear speech, from the samples' RMS: about -55 dB to -15 dB. */
export function voiceLevel(samples: ArrayLike<number>) {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  const db = 20 * Math.log10(Math.sqrt(sum / samples.length) + 1e-8);
  return Math.max(0, Math.min(1, (db + 55) / 40));
}

/** Target sample rate for direct local dictation WAVs (matches Whisper's native 16 kHz mono PCM). */
const WAV_SAMPLE_RATE = 16_000;
/** Cap in-memory PCM capture at 5 minutes (~9.6 MB WAV); longer dictations fall back cleanly to compressed MediaRecorder. */
const MAX_PCM_SECONDS = 300;

/**
 * Downsample mono Float32 PCM chunks to a 16 kHz mono 16-bit PCM WAV Blob.
 * Uses box-averaging when downsampling to avoid aliasing and produces a standard 44-byte RIFF header
 * that the local engine feeds directly to Whisper without spawning FFmpeg.
 */
export function encodeWav16k(chunks: readonly Float32Array[], sourceRate: number): Blob {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  if (!total || !(sourceRate > 0)) return new Blob([], { type: "audio/wav" });

  const flat = chunks.length === 1 ? chunks[0]! : (() => {
    const merged = new Float32Array(total);
    let at = 0;
    for (const chunk of chunks) { merged.set(chunk, at); at += chunk.length; }
    return merged;
  })();

  const pcm = encodePcm16k(flat, sourceRate);
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  writeAscii(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, WAV_SAMPLE_RATE, true);
  view.setUint32(28, WAV_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  return new Blob([header, pcm], { type: "audio/wav" });
}

export function encodePcm16k(samples: Float32Array, sourceRate: number): ArrayBuffer {
  if (!samples.length || !(sourceRate > 0)) return new ArrayBuffer(0);
  const ratio = sourceRate / WAV_SAMPLE_RATE;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const buffer = new ArrayBuffer(outLength * 2);
  const view = new DataView(buffer);
  const total = samples.length;
  if (ratio >= 1) {
    for (let i = 0; i < outLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(total, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += samples[j]!;
      const sample = Math.max(-1, Math.min(1, sum / (end - start)));
      view.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), true);
    }
  } else {
    for (let i = 0; i < outLength; i++) {
      const pos = i * ratio;
      const idx = Math.min(total - 1, Math.floor(pos));
      const next = Math.min(total - 1, idx + 1);
      const frac = pos - idx;
      const sample = Math.max(-1, Math.min(1, samples[idx]! * (1 - frac) + samples[next]! * frac));
      view.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), true);
    }
  }
  return buffer;
}

function pickMime(): string {
  const prefs = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  for (const m of prefs) if (MediaRecorder.isTypeSupported(m)) return m;
  return "";
}

/**
 * How long the microphone stays open after a recording, so the next one starts at once. Opening it takes a moment, and
 * with Bluetooth headphones a second or two of silence besides, and an editor who starts talking as they press lost
 * their first words: most often the timestamp the request was about (2026-12-08). It closes sooner when Scarlet's
 * window loses focus or is hidden.
 */
const WARM_MS = 60_000;
let warmMs = WARM_MS;
/** The sound just before a press, kept while the microphone is warm and put at the start of the next recording. */
const PREROLL_SECONDS = 0.5;
/** The longest the recording waits for the microphone's first sound before it shows as listening anyway. */
const READY_TIMEOUT_MS = 1_500;
const READY_POLL_MS = 40;

/** An open microphone: its stream, the level meter, and the PCM tap that feeds a recording or, while warm, the pre-roll. */
interface Mic {
  stream: MediaStream;
  wantsWav: boolean;
  audio?: AudioContext;
  analyser?: AnalyserNode;
  samples?: Float32Array<ArrayBuffer>;
  /** Whether mono PCM is tapped for a direct 16 kHz WAV. */
  pcm: boolean;
  rate: number;
  /** Where the tap's samples go while a recording runs. While warm they go to `ring`. */
  tap: ((chunk: Float32Array) => void) | null;
  ring: Float32Array[];
  ringSamples: number;
  /** Real sound has come in: a microphone switching over (Bluetooth) sends only zeros at first. */
  heard: boolean;
  disconnect(): void;
  timer?: ReturnType<typeof setTimeout>;
}

/** The microphone kept open between recordings, with nobody recording from it. */
let warm: Mic | null = null;
let watching = false;

/** How long a microphone stays open after a recording. 0 closes it as each recording ends (tests). */
export function setMicWarmMs(ms: number) {
  warmMs = ms;
  if (!ms) releaseWarmMic();
}

/** Close the microphone kept open between recordings, if there is one. */
export function releaseWarmMic() {
  if (warm) closeMic(warm);
}

const tracksLive = (stream: MediaStream) => {
  const tracks = stream.getTracks();
  return tracks.length > 0 && tracks.every(track => (track as { readyState?: string }).readyState !== "ended");
};

function closeMic(mic: Mic) {
  if (warm === mic) warm = null;
  if (mic.timer !== undefined) clearTimeout(mic.timer);
  mic.timer = undefined;
  mic.tap = null;
  mic.ring = [];
  mic.ringSamples = 0;
  mic.disconnect();
  void mic.audio?.close().catch(() => {});
  mic.stream.getTracks().forEach((t) => t.stop());
}

/** A window that loses focus, hides or goes away lets go of a warm microphone at once. */
function watchWarmMic() {
  if (watching || typeof window === "undefined") return;
  watching = true;
  const drop = () => { if (warm) closeMic(warm); };
  window.addEventListener("blur", drop);
  window.addEventListener("pagehide", drop);
  document.addEventListener("visibilitychange", () => { if (document.hidden) drop(); });
}

/** A recording is over: keep its microphone warm for the next one, or close it. */
function parkMic(mic: Mic) {
  mic.tap = null;
  mic.ring = [];
  mic.ringSamples = 0;
  const focused = typeof document.hasFocus !== "function" || document.hasFocus();
  if (!warmMs || !tracksLive(mic.stream) || document.hidden || !focused) return closeMic(mic);
  if (warm && warm !== mic) closeMic(warm);
  warm = mic;
  watchWarmMic();
  mic.timer = setTimeout(() => closeMic(mic), warmMs);
}

/** The warm microphone, taken for a recording, and the sound from just before the press. */
function takeWarmMic(wantsWav: boolean): { mic: Mic; preroll: Float32Array[] } | undefined {
  const mic = warm;
  if (!mic) return undefined;
  if (mic.wantsWav !== wantsWav || !tracksLive(mic.stream)) {
    closeMic(mic);
    return undefined;
  }
  warm = null;
  if (mic.timer !== undefined) clearTimeout(mic.timer);
  mic.timer = undefined;
  const preroll = mic.ring;
  mic.ring = [];
  mic.ringSamples = 0;
  return { mic, preroll };
}

function keepPreroll(mic: Mic, chunk: Float32Array) {
  mic.ring.push(chunk);
  mic.ringSamples += chunk.length;
  const keep = Math.round(PREROLL_SECONDS * mic.rate);
  while (mic.ringSamples > keep) {
    const extra = mic.ringSamples - keep, first = mic.ring[0]!;
    if (first.length <= extra) mic.ring.shift();
    else mic.ring[0] = first.subarray(extra);
    mic.ringSamples -= Math.min(first.length, extra);
  }
}

/** Hook the meter, and the PCM tap when wanted, to a newly opened stream. Without Web Audio the recording goes on with neither. */
function openMic(stream: MediaStream, wantsWav: boolean): Mic {
  const mic: Mic = { stream, wantsWav, pcm: false, rate: 0, tap: null, ring: [], ringSamples: 0, heard: false, disconnect: () => {} };
  try {
    const audio = new AudioContext();
    const analyser = audio.createAnalyser();
    analyser.fftSize = 1024;
    const source = audio.createMediaStreamSource(stream);
    source.connect(analyser);
    mic.audio = audio;
    mic.analyser = analyser;
    mic.samples = new Float32Array(analyser.fftSize);
    let disconnectPcm: (() => void) | undefined;
    if (wantsWav && typeof audio.createScriptProcessor === "function" && typeof audio.createGain === "function" && audio.sampleRate > 0) {
      mic.pcm = true;
      mic.rate = audio.sampleRate;
      const processor = audio.createScriptProcessor(4096, 1, 1);
      const silence = audio.createGain();
      silence.gain.value = 0;
      processor.onaudioprocess = (event) => {
        const channel = event.inputBuffer.getChannelData(0);
        if (!channel.length) return;
        const chunk = new Float32Array(channel);
        if (!mic.heard && chunk.some(v => v !== 0)) mic.heard = true;
        if (mic.tap) mic.tap(chunk);
        else keepPreroll(mic, chunk);
      };
      source.connect(processor);
      processor.connect(silence);
      silence.connect(audio.destination);
      disconnectPcm = () => {
        processor.onaudioprocess = null;
        try { source.disconnect(processor); } catch { /* already disconnected */ }
        try { processor.disconnect(); } catch { /* already disconnected */ }
        try { silence.disconnect(); } catch { /* already disconnected */ }
      };
    }
    mic.disconnect = () => { disconnectPcm?.(); };
    void audio.resume().catch(() => {});
  } catch (err) {
    // No meter: the recording goes on, and the ring stays still.
    appLog("voice", "meter-failed", { name: errorName(err) }, { level: "warn" });
  }
  return mic;
}

/** Whether the microphone has sent real sound yet, from the PCM tap or the level meter. */
function micHeard(mic: Mic) {
  if (mic.heard) return true;
  if (!mic.analyser || !mic.samples) return false;
  mic.analyser.getFloatTimeDomainData(mic.samples);
  for (let i = 0; i < mic.samples.length; i++) if (mic.samples[i] !== 0) return (mic.heard = true);
  return false;
}

/**
 * Microphone capture. Captures 16 kHz mono WAV directly when running locally (skipping FFmpeg
 * conversion on the engine) and always runs MediaRecorder (webm/opus or mp4/aac) as a fallback
 * for remote hosts, long recordings, or environments without Web Audio capture.
 *
 * The microphone stays open a minute after each recording (`WARM_MS`), so the next starts at once and keeps the half
 * second before its press. "recording", the state that shows the stop button, waits for the microphone's first real
 * sound: until then the button says the microphone is starting, so the editor knows when to speak. What comes in
 * meanwhile is kept.
 */
export function useRecorder(onResult: (r: RecorderResult) => void, opts?: { localOnly?: boolean; preferWav?: boolean; startStream?: StartRecorderStream }) {
  const [state, setState] = useState<RecorderState>(() =>
    typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia ? "unsupported" : "idle",
  );
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [streamUpdate, setStreamUpdate] = useState<RecorderStreamUpdate>(null);
  const rec = useRef<MediaRecorder | null>(null);
  const mic = useRef<Mic | null>(null);
  const startedAt = useRef(0);
  const timer = useRef<number | null>(null);
  const readyTimer = useRef<number | null>(null);
  const cancelled = useRef(false);
  const pending = useRef<symbol | null>(null);
  const options = useRef(opts);
  options.current = opts;
  const stream = useRef<RecorderStream | undefined>(undefined);
  const streamSession = useRef<symbol | null>(null);
  const showPreview = useCallback((visible: boolean) => stream.current?.showPreview?.(visible), []);
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;

  const cleanup = useCallback(() => {
    stream.current?.cancel();
    stream.current = undefined;
    if (timer.current !== null) window.clearInterval(timer.current);
    timer.current = null;
    if (readyTimer.current !== null) window.clearInterval(readyTimer.current);
    readyTimer.current = null;
    const open = mic.current;
    mic.current = null;
    rec.current = null;
    if (open) parkMic(open);
  }, []);

  /** The voice's level this moment, from 0 to 1. Without a meter, as when audio can't be read here, 0. */
  const readLevel = useCallback(() => {
    const m = mic.current;
    if (!m?.analyser || !m.samples) return 0;
    m.analyser.getFloatTimeDomainData(m.samples);
    return voiceLevel(m.samples);
  }, []);

  const stop = useCallback(
    (discard = false) => {
      if (pending.current) {
        pending.current = null;
        setState("idle");
      }
      const r = rec.current;
      if (!r) return;
      if (stream.current && mic.current) mic.current.tap = null;
      if (discard) {
        cancelled.current = true;
        streamSession.current = null;
        const live = stream.current;
        stream.current = undefined;
        live?.cancel();
      }
      setStreamUpdate(update => discard || update?.type === "interrupted" ? null : update);
      if (r.state !== "inactive") r.stop();
    },
    [],
  );

  const start = useCallback(async (stillHeld?: () => boolean) => {
    if (pending.current || rec.current) { appLog("voice", "start-ignored", { reason: "busy" }); return; }
    if (state === "unsupported") { appLog("voice", "start-ignored", { reason: "unsupported" }); return; }
    const request = Symbol();
    const { startStream, preferWav = true, localOnly = false } = options.current ?? {};
    pending.current = request;
    streamSession.current = startStream ? request : null;
    const deliver = onResultRef.current;
    const pressedAt = performance.now();
    setError(null);
    setStreamUpdate(null);
    setState("requesting");
    try {
      const reused = takeWarmMic(preferWav);
      let open: Mic;
      if (reused) {
        open = reused.mic;
      } else {
        let s: MediaStream;
        try {
          s = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          });
        } catch (constraintErr) {
          if (pending.current !== request) return;
          const errName = constraintErr instanceof DOMException ? constraintErr.name : "";
          if (errName === "OverconstrainedError" || errName === "TypeError") {
            s = await navigator.mediaDevices.getUserMedia({ audio: true });
          } else {
            throw constraintErr;
          }
        }
        if (pending.current !== request || (stillHeld && !stillHeld())) {
          s.getTracks().forEach((track) => track.stop());
          // Let go of, or stopped, while the microphone was still being opened: nothing was recorded.
          appLog("voice", "stop", { reason: "before-start" });
          if (pending.current === request) {
            pending.current = null;
            setState("idle");
          }
          return;
        }
        open = openMic(s, preferWav);
      }
      mic.current = open;
      const preroll = reused?.preroll ?? [];
      const capture = { chunks: [...preroll], samples: preroll.reduce((n, c) => n + c.length, 0), rate: open.rate, overflow: false };
      if (open.pcm) {
        const maxSamples = Math.round(MAX_PCM_SECONDS * open.rate);
        open.tap = (chunk) => {
          stream.current?.write(chunk);
          if (capture.overflow) return;
          if (capture.samples + chunk.length > maxSamples) {
            capture.overflow = true;
            capture.chunks.length = 0;
            return;
          }
          capture.chunks.push(chunk);
          capture.samples += chunk.length;
        };
      }
      const s = open.stream;
      const mimeType = pickMime();
      let r: MediaRecorder;
      try {
        r = new MediaRecorder(s, mimeType ? { mimeType, audioBitsPerSecond: 32_000 } : undefined);
      } catch {
        r = new MediaRecorder(s, mimeType ? { mimeType } : undefined);
      }
      const chunks: Blob[] = [];
      const beganAt = performance.now();
      cancelled.current = false;
      let failed = false;
      r.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };
      r.onstop = () => {
        const current = rec.current === r;
        r.onstop = null;
        r.ondataavailable = null;
        r.onerror = null;
        if (!current && !failed) return;
        const seconds = (performance.now() - beganAt) / 1000;
        const canDeliver = current && !failed && !cancelled.current && seconds >= 0.4;
        const useWav = canDeliver && !capture.overflow && capture.samples > 0 && capture.rate > 0;
        const blob = useWav
          ? encodeWav16k(capture.chunks, capture.rate)
          : new Blob(chunks, { type: r.mimeType || mimeType || "audio/webm" });
        const deliverable = canDeliver && blob.size > 0;
        const liveText = deliverable ? stream.current?.finish : undefined;
        const liveConnection = deliverable ? stream.current?.connection : undefined;
        const reason = failed ? "failed" : cancelled.current ? "discard" : !blob.size ? "empty" : seconds < 0.4 ? "too-short" : "send";
        appLog("voice", "stop", { reason, seconds, bytes: blob.size });
        // A stop from a failed microphone can arrive after a new recording is already under way.
        if (!current) return;
        if (liveText) stream.current = undefined;
        else streamSession.current = null;
        cleanup();
        setStreamUpdate(update => !liveText || update?.type === "interrupted" ? null : update);
        setState("idle");
        setElapsed(0);
        if (deliverable) deliver({ blob, seconds, mimeType: blob.type, ...(localOnly && { localOnly }), ...(liveText && { liveText }), ...(liveConnection && { liveConnection }) });
      };
      r.onerror = () => {
        if (rec.current !== r) return;
        failed = true;
        appLog("error", "microphone", { when: "recording" }, { level: "warn" });
        streamSession.current = null;
        cleanup();
        setStreamUpdate(null);
        setElapsed(0);
        setError("Recording failed.");
        setState("error");
      };
      rec.current = r;
      startedAt.current = beganAt;
      r.start(1000);
      if (open.pcm && startStream) {
        const onUpdate = (update: RecorderStreamUpdate) => {
          if (streamSession.current !== request) return;
          setStreamUpdate(update?.type === "interrupted" && r.state === "inactive" ? null : update);
        };
        try {
          stream.current = startStream(open.rate, onUpdate);
        } catch {
          onUpdate({ type: "interrupted" });
        }
        for (const chunk of preroll) stream.current?.write(chunk);
      }
      pending.current = null;
      appLog("voice", "start", { warm: !!reused });
      // Listening shows once real sound comes in, or after READY_TIMEOUT_MS whatever the microphone sends.
      const live = () => {
        if (readyTimer.current !== null) window.clearInterval(readyTimer.current);
        readyTimer.current = null;
        if (rec.current !== r) return;
        setState("recording");
        const ms = performance.now() - pressedAt;
        if (ms >= READY_POLL_MS) appLog("voice", "ready", { ms: Math.round(ms), heard: open.heard });
        let lastSecond = 0;
        timer.current = window.setInterval(() => {
          const sec = (performance.now() - startedAt.current) / 1000;
          const whole = Math.floor(sec);
          if (whole !== lastSecond) {
            lastSecond = whole;
            setElapsed(sec);
          }
        }, 200);
      };
      if (!open.analyser || micHeard(open)) live();
      else {
        const waitFrom = performance.now();
        readyTimer.current = window.setInterval(() => {
          if (micHeard(open) || performance.now() - waitFrom >= READY_TIMEOUT_MS) live();
        }, READY_POLL_MS);
      }
    } catch (err) {
      if (pending.current !== request) return;
      pending.current = null;
      cleanup();
      const name = err instanceof DOMException ? err.name : "";
      appLog("error", "microphone", { when: "starting", name: name || (err instanceof Error ? err.name : "unknown") }, { level: "warn" });
      if (name === "NotAllowedError" || name === "SecurityError") {
        setError("Microphone access was denied. Allow the microphone for Scarlet and try again.");
        setState("denied");
      } else if (name === "NotFoundError") {
        setError("No microphone found.");
        setState("error");
      } else {
        setError(err instanceof Error ? err.message : "Couldn’t start recording.");
        setState("error");
      }
    }
  }, [cleanup, state]);

  useEffect(() => {
    const endStream = () => {
      // A click can still be waiting for microphone access when the editor leaves the window.
      if (pending.current && pending.current === streamSession.current) stop(true);
      // What was said by then is finished for review, as Stop does.
      else if (stream.current) stop();
    };
    const onVisibility = () => { if (document.hidden) endStream(); };
    window.addEventListener("blur", endStream);
    window.addEventListener("pagehide", endStream);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", endStream);
      window.removeEventListener("pagehide", endStream);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [stop]);

  useEffect(() => () => {
    pending.current = null;
    streamSession.current = null;
    cancelled.current = true;
    if (rec.current) {
      rec.current.onstop = null;
      if (rec.current.state !== "inactive") {
        appLog("voice", "stop", { reason: "unmount", seconds: (performance.now() - startedAt.current) / 1000 });
        rec.current.stop();
      }
    }
    cleanup();
  }, [cleanup]);

  return { state, elapsed, error, start, stop, readLevel, streamUpdate, showPreview, recording: state === "recording" };
}
