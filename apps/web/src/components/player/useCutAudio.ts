import { useEffect, useRef } from "react";
import { appLog, errorName } from "../../lib/appLog";
import { usePlayerStore } from "../../stores/player";

/** How long the output device stays open after the editor's last press or move with nothing playing. */
export const AUDIO_REST_MS = 120_000;

// Opening output while WebKit attaches the first video can hold up both the picture
// and the UI. Let the initial file and its standby decoders settle first.
export const AUDIO_PRIME_MS = 150;

// A quick trip through Projects can reuse one running clock. It carries no project
// audio. Hiding the app releases it immediately.
const SWITCH_MS = 15_000;
type SilentClock = { context: AudioContext; close: () => void };
let spare: { clock: SilentClock; timer: ReturnType<typeof setTimeout> } | undefined;

function detachClock() {
  if (!spare) return;
  const { clock, timer } = spare;
  spare = undefined;
  clearTimeout(timer);
  document.removeEventListener("visibilitychange", releaseClock);
  return clock;
}

function releaseClock() {
  detachClock()?.close();
}

function keepClock(clock: SilentClock) {
  releaseClock();
  spare = { clock, timer: setTimeout(releaseClock, SWITCH_MS) };
  document.addEventListener("visibilitychange", releaseClock);
}

function startClock(): SilentClock {
  const context = new AudioContext({ latencyHint: "interactive" });
  try {
    const gain = context.createGain();
    gain.gain.value = 0;
    const oscillator = context.createOscillator();
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    return { context, close() {
      oscillator.stop();
      oscillator.disconnect();
      gain.disconnect();
      void context.close().catch(() => {});
    } };
  } catch (error) {
    void context.close().catch(() => {});
    throw error;
  }
}

/** Native WebKit can take several frames to open its output device, even with a decoded
 * picture waiting. A silent clock keeps that device ready for the duration of cut review.
 * Audio from every file and MediaSource continues through its own native media element.
 *
 * Outside review, keep it open while playing or until two minutes after the last press, key or pointer move
 * at the video. Without it the video's clock
 * held for 267 ms about 0.3 s after Play, on 61 of 142 plays started with Space and 65 of 86 passages opened, against
 * 1 of 227 steps to the next cut in review (a week of playback logs to 2026-11-14). It closes when they leave, so an
 * open project doesn't hold the device for hours. */
export function useCutAudio({ visible, active, review, preparing = false }: {
  visible: boolean; active: boolean; review: boolean; preparing?: boolean;
}) {
  const atVideo = useRef(active);
  atVideo.current = active;
  const always = useRef(review || preparing);
  always.current = review || preparing;
  const warm = useRef<(immediate: boolean) => void | (() => void)>(undefined);
  useEffect(() => {
    if (!visible || !window.AudioContext) return;
    let clock: SilentClock | undefined;
    let rest: ReturnType<typeof setTimeout> | undefined;
    // A moving pointer asks again and again. Report each failure once.
    const warned = new Set<string>();
    const failed = (stage: "create" | "resume", err: unknown) => {
      if (warned.has(stage)) return;
      warned.add(stage);
      appLog("playback", "audio-context-failed", { stage, name: errorName(err) }, { level: "warn" });
    };
    const idle = () => {
      if (always.current || usePlayerStore.getState().playing) rest = setTimeout(idle, AUDIO_REST_MS);
      else { clock?.close(); clock = undefined; }
    };
    let stayed = -Infinity;
    let primed = false;
    const stay = () => {
      if (!primed || !atVideo.current) return;
      if (!clock) {
        try { clock = startClock(); } catch (err) { failed("create", err); return; }
      }
      // A moving pointer asks hundreds of times a second.
      if (performance.now() - stayed < 1000) return;
      stayed = performance.now();
      clearTimeout(rest);
      rest = setTimeout(idle, AUDIO_REST_MS);
    };
    // The oscillator opens the device asynchronously. WebKit reports "suspended" until
    // that finishes. Calling resume on creation can block the UI for the entire startup.
    // Retry only an existing clock on a gesture, for WebViews that require one.
    const gesture = () => {
      if (!atVideo.current) return;
      if (clock?.context.state === "suspended") void clock.context.resume().catch(err => failed("resume", err));
      stay();
    };
    warm.current = immediate => {
      if (!clock) {
        const waiting = detachClock();
        if (waiting?.context.state === "running") clock = waiting;
        else waiting?.close();
      }
      const prime = () => {
        primed = true;
        stayed = -Infinity;
        stay();
      };
      if (clock || immediate) return prime();
      // Let the first picture and its standby decoders settle before opening output.
      let timer: ReturnType<typeof setTimeout>;
      const events = ["click", "keydown", "loadstart"];
      const cancel = () => {
        clearTimeout(timer);
        for (const event of events) window.removeEventListener(event, schedule, true);
      };
      const schedule = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { cancel(); prime(); }, AUDIO_PRIME_MS);
      };
      for (const event of events) window.addEventListener(event, schedule, true);
      schedule();
      return cancel;
    };
    window.addEventListener("pointerdown", gesture, true);
    window.addEventListener("keydown", gesture, true);
    window.addEventListener("pointermove", stay, { capture: true, passive: true });
    return () => {
      clearTimeout(rest);
      window.removeEventListener("pointerdown", gesture, true);
      window.removeEventListener("keydown", gesture, true);
      window.removeEventListener("pointermove", stay, true);
      warm.current = undefined;
      if (clock && !document.hidden && clock.context.state === "running") keepClock(clock);
      else clock?.close();
    };
  }, [visible]);

  // Keep a live clock across panels. A cut opened for review takes priority over delayed preparation.
  useEffect(() => {
    if (visible && active) return warm.current?.(review);
  }, [visible, active, review, preparing]);
}
