import { useCallback, useEffect, useRef, useState } from "react";
import { appLog, errorName } from "./appLog";

export type RecorderState = "idle" | "requesting" | "recording" | "denied" | "unsupported" | "error";

export interface RecorderResult {
  blob: Blob;
  seconds: number;
  mimeType: string;
}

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

  const ratio = sourceRate / WAV_SAMPLE_RATE;
  const outLength = Math.max(1, Math.round(total / ratio));
  const buffer = new ArrayBuffer(44 + outLength * 2);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + outLength * 2, true);
  writeAscii(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, WAV_SAMPLE_RATE, true);
  view.setUint32(28, WAV_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, outLength * 2, true);

  const flat = chunks.length === 1 ? chunks[0]! : (() => {
    const merged = new Float32Array(total);
    let at = 0;
    for (const chunk of chunks) { merged.set(chunk, at); at += chunk.length; }
    return merged;
  })();

  if (ratio >= 1) {
    for (let i = 0; i < outLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(total, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += flat[j]!;
      const sample = Math.max(-1, Math.min(1, sum / (end - start)));
      view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), true);
    }
  } else {
    for (let i = 0; i < outLength; i++) {
      const pos = i * ratio;
      const idx = Math.min(total - 1, Math.floor(pos));
      const next = Math.min(total - 1, idx + 1);
      const frac = pos - idx;
      const sample = Math.max(-1, Math.min(1, flat[idx]! * (1 - frac) + flat[next]! * frac));
      view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), true);
    }
  }
  return new Blob([buffer], { type: "audio/wav" });
}

function pickMime(): string {
  const prefs = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  for (const m of prefs) if (MediaRecorder.isTypeSupported(m)) return m;
  return "";
}

/**
 * Microphone capture. Captures 16 kHz mono WAV directly when running locally (skipping FFmpeg
 * conversion on the engine) and always runs MediaRecorder (webm/opus or mp4/aac) as a fallback
 * for remote hosts, long recordings, or environments without Web Audio capture.
 */
export function useRecorder(onResult: (r: RecorderResult) => void, opts?: { preferWav?: boolean }) {
  const [state, setState] = useState<RecorderState>(() =>
    typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia ? "unsupported" : "idle",
  );
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const chunks = useRef<Blob[]>([]);
  const startedAt = useRef(0);
  const timer = useRef<number | null>(null);
  const cancelled = useRef(false);
  const pending = useRef<symbol | null>(null);
  // Reads the microphone's level while recording, for the button's ring and bars. Optionally taps mono PCM for direct 16 kHz WAV.
  const meter = useRef<{
    audio: AudioContext;
    analyser: AnalyserNode;
    samples: Float32Array<ArrayBuffer>;
    disconnectPcm?: () => void;
  } | null>(null);
  const pcm = useRef<{ chunks: Float32Array[]; samples: number; rate: number; overflow: boolean }>({ chunks: [], samples: 0, rate: 0, overflow: false });
  const preferWavRef = useRef(opts?.preferWav ?? true);
  preferWavRef.current = opts?.preferWav ?? true;
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;

  const cleanup = useCallback(() => {
    if (timer.current !== null) window.clearInterval(timer.current);
    timer.current = null;
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    rec.current = null;
    meter.current?.disconnectPcm?.();
    void meter.current?.audio.close().catch(() => {});
    meter.current = null;
    pcm.current = { chunks: [], samples: 0, rate: 0, overflow: false };
  }, []);

  /** The voice's level this moment, from 0 to 1. Without a meter, as when audio can't be read here, 0. */
  const readLevel = useCallback(() => {
    const m = meter.current;
    if (!m) return 0;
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
      if (r.state === "inactive") {
        if (discard) cancelled.current = true;
        return;
      }
      cancelled.current = discard;
      r.stop();
    },
    [],
  );

  const start = useCallback(async (stillHeld?: () => boolean) => {
    if (pending.current || rec.current) { appLog("voice", "start-ignored", { reason: "busy" }); return; }
    if (state === "unsupported") { appLog("voice", "start-ignored", { reason: "unsupported" }); return; }
    const request = Symbol();
    pending.current = request;
    const deliver = onResultRef.current;
    setError(null);
    setState("requesting");
    try {
      let s: MediaStream;
      try {
        s = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch (constraintErr) {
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
      stream.current = s;
      pcm.current = { chunks: [], samples: 0, rate: 0, overflow: false };
      try {
        const audio = new AudioContext();
        const analyser = audio.createAnalyser();
        analyser.fftSize = 1024;
        const source = audio.createMediaStreamSource(s);
        source.connect(analyser);
        let disconnectPcm: (() => void) | undefined;
        if (preferWavRef.current && typeof audio.createScriptProcessor === "function" && typeof audio.createGain === "function" && audio.sampleRate > 0) {
          const capture = pcm.current;
          capture.rate = audio.sampleRate;
          const maxSamples = Math.round(MAX_PCM_SECONDS * audio.sampleRate);
          const processor = audio.createScriptProcessor(4096, 1, 1);
          const silence = audio.createGain();
          silence.gain.value = 0;
          processor.onaudioprocess = (event) => {
            if (capture.overflow) return;
            const channel = event.inputBuffer.getChannelData(0);
            if (!channel.length) return;
            if (capture.samples + channel.length > maxSamples) {
              capture.overflow = true;
              capture.chunks.length = 0;
              return;
            }
            capture.chunks.push(new Float32Array(channel));
            capture.samples += channel.length;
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
        meter.current = { audio, analyser, samples: new Float32Array(analyser.fftSize), disconnectPcm };
        void audio.resume().catch(() => {});
      } catch (err) {
        // No meter: the recording goes on, and the ring stays still.
        appLog("voice", "meter-failed", { name: errorName(err) }, { level: "warn" });
      }
      const mimeType = pickMime();
      let r: MediaRecorder;
      try {
        r = new MediaRecorder(s, mimeType ? { mimeType, audioBitsPerSecond: 32_000 } : undefined);
      } catch {
        r = new MediaRecorder(s, mimeType ? { mimeType } : undefined);
      }
      chunks.current = [];
      cancelled.current = false;
      let failed = false;
      r.ondataavailable = (e) => {
        if (e.data.size) chunks.current.push(e.data);
      };
      r.onstop = () => {
        const seconds = (performance.now() - startedAt.current) / 1000;
        const capturedPcm = pcm.current;
        const useWav = !failed && !cancelled.current && seconds >= 0.4 && !capturedPcm.overflow && capturedPcm.samples > 0 && capturedPcm.rate > 0;
        const blob = useWav
          ? encodeWav16k(capturedPcm.chunks, capturedPcm.rate)
          : new Blob(chunks.current, { type: r.mimeType || mimeType || "audio/webm" });
        cleanup();
        // A recorder that failed stops too. It has already said so, and what it caught is not a finished message.
        if (!failed) setState("idle");
        setElapsed(0);
        const reason = failed ? "failed" : cancelled.current ? "discard" : !blob.size ? "empty" : seconds < 0.4 ? "too-short" : "send";
        appLog("voice", "stop", { reason, seconds, bytes: blob.size });
        if (!failed && !cancelled.current && blob.size > 0 && seconds >= 0.4) {
          deliver({ blob, seconds, mimeType: blob.type });
        }
      };
      r.onerror = () => {
        failed = true;
        appLog("error", "microphone", { when: "recording" }, { level: "warn" });
        cleanup();
        setError("Recording failed.");
        setState("error");
      };
      rec.current = r;
      startedAt.current = performance.now();
      r.start(1000);
      pending.current = null;
      setState("recording");
      appLog("voice", "start");
      let lastSecond = 0;
      timer.current = window.setInterval(() => {
        const sec = (performance.now() - startedAt.current) / 1000;
        const whole = Math.floor(sec);
        if (whole !== lastSecond) {
          lastSecond = whole;
          setElapsed(sec);
        }
      }, 200);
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

  useEffect(() => () => {
    pending.current = null;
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

  return { state, elapsed, error, start, stop, readLevel, recording: state === "recording" };
}
