import { useContext, useEffect, useLayoutEffect, useRef } from "react";
import { DictationBar } from "./DictationBar";
import { appLog } from "../../lib/appLog";
import { clock } from "../../lib/format";
import { PageCovered } from "../../lib/pageVisibility";
import { releaseWarmMic, useRecorder, type RecorderResult, type StartRecorderStream } from "../../lib/recorder";
import type { useSpeech } from "../../lib/speech";
import { isComposing } from "../../lib/hotkeys";
import { formatBinding, matchesBinding, useShortcutsStore } from "../../stores/shortcuts";
import { useUiStore } from "../../stores/ui";
import { Icon, Spinner } from "../ui/primitives";

const REVIEW_RECORDING = "Stop and review (Esc to discard)";

/** Relative heights shaping the 8 subtle voice bars during recording (edges calmer than center). */
const BAR_WEIGHTS = [0.42, 0.72, 1, 0.68, 0.88, 0.55, 0.78, 0.4];

// Handle Escape before workspace shortcuts so it never clears the draft or closes a card.
const escapeHandlers = new Set<() => void>();
if (typeof window !== "undefined") {
  window.addEventListener("keydown", e => {
    if (e.key !== "Escape" || !escapeHandlers.size || e.metaKey || e.ctrlKey || e.altKey || isComposing(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    // This Esc goes no further, so nothing after it hears or logs it: it is said here.
    appLog("voice", "escape-key", { recordings: escapeHandlers.size });
    for (const handle of [...escapeHandlers]) handle();
  }, true);
}

export type MicActivityState = "idle" | "requesting" | "recording";

export interface MicButtonProps {
  onResult: (r: RecorderResult) => void;
  onStart?(): void;
  /** Only a prompt offers Send. Stop and releasing the hold key still mean review. */
  prompt?: boolean;
  onSend?(): void;
  sending?: boolean;
  onRecording?(on: boolean): void;
  onState?(state: MicActivityState): void;
  onError?(message: string): void;
  /** True while the last recording is being transcribed; shows a clear Transcribing… strip with Cancel. */
  transcribing?: boolean;
  /** Abort the in-flight transcription (triggered by Cancel button or Esc). */
  onCancelTranscribe?(): void;
  /** Prefer local 16 kHz mono PCM WAV capture (skipping server FFmpeg conversion). */
  preferWav?: boolean;
  localOnly?: boolean;
  startStream?: StartRecorderStream;
  disabled?: boolean;
  disabledReason?: string;
  followHold?: boolean;
  label?: string;
}

export function DictationRetry({ speech, onRetry }: { speech: ReturnType<typeof useSpeech>; onRetry(): void }) {
  if (!speech.canRetry) return null;
  return speech.signInRequired
    ? <button type="button" className="simple-link composer-retry" disabled={speech.signingIn}
        onClick={() => void speech.signInAgain()}>{speech.signingIn ? "Waiting for sign-in…" : "Sign in again"}</button>
    : <button type="button" className="simple-link composer-retry" onClick={onRetry}>Retry</button>;
}

export function MicButton({
  onResult,
  onStart,
  prompt,
  onSend,
  sending,
  onRecording,
  onState,
  onError,
  transcribing = false,
  onCancelTranscribe,
  preferWav = true,
  localOnly,
  startStream,
  disabled,
  disabledReason,
  followHold = false,
  label = "Record a voice note",
}: MicButtonProps) {
  const rec = useRecorder(onResult, { preferWav, startStream, localOnly });
  const preview = rec.streamUpdate?.type === "preview" ? rec.streamUpdate.text : "";
  const previewRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const view = previewRef.current;
    if (view) view.scrollTop = view.scrollHeight;
  }, [preview]);
  useEffect(() => { if (rec.error) onError?.(rec.error); }, [onError, rec.error]);
  const hold = useUiStore((s) => s.voiceHold);
  const voiceHoldBinding = useShortcutsStore((s) => s.bindings.voiceHold);
  const heldRef = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  const barsRef = useRef<HTMLSpanElement>(null);

  // While it records, a ring round the button and subtle level bars move with the voice, so the editor sees it hears
  // them. Both are set directly in the DOM each frame, not through React. With motion reduced they stay calm and still.
  const { recording, readLevel } = rec;
  useEffect(() => {
    const el = button.current;
    if (prompt || !recording || !el) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let shown = 0, phase = 0;
    let frame = requestAnimationFrame(function draw() {
      const level = readLevel();
      shown = Math.max(level, shown * 0.86);
      phase += 0.22;
      if (reduceMotion.matches) {
        el.style.removeProperty("--voice");
        const bars = barsRef.current?.children;
        if (bars) {
          for (let i = 0; i < bars.length; i++) {
            const bar = bars[i] as HTMLElement;
            bar.style.removeProperty("height");
            bar.classList.remove("is-hot");
          }
        }
      } else {
        el.style.setProperty("--voice", shown.toFixed(3));
        const bars = barsRef.current?.children;
        if (bars) {
          for (let i = 0; i < bars.length; i++) {
            const bar = bars[i] as HTMLElement;
            const mod = 0.62 + 0.38 * Math.abs(Math.sin(phase + i * 0.85));
            const h = Math.round(3 + shown * BAR_WEIGHTS[i]! * mod * 13);
            bar.style.height = `${h}px`;
            bar.classList.toggle("is-hot", h >= 10);
          }
        }
      }
      frame = requestAnimationFrame(draw);
    });
    return () => { cancelAnimationFrame(frame); el.style.removeProperty("--voice"); };
  }, [prompt, recording, readLevel]);

  // From asking for the microphone until the recording stops, what is said is a message on its way.
  const live = rec.state === "requesting" || rec.state === "recording";
  const activityState: MicActivityState = rec.state === "recording" ? "recording" : rec.state === "requesting" ? "requesting" : "idle";
  const onRecordingRef = useRef(onRecording);
  onRecordingRef.current = onRecording;
  const onStateRef = useRef(onState);
  onStateRef.current = onState;
  useEffect(() => { onRecordingRef.current?.(live); }, [live]);
  useEffect(() => { onStateRef.current?.(activityState); }, [activityState]);

  // Settings can take the key-up from a held shortcut. Finish either kind of recording
  // for review, then release the microphone once the recorder has delivered its audio.
  const covered = useContext(PageCovered);
  const stop = rec.stop;
  useLayoutEffect(() => {
    if (!covered) return;
    // A new hold can belong to the prompt on top of this page.
    if (heldRef.current) useUiStore.getState().setVoiceHold(false);
    heldRef.current = false;
    if (live) stop();
    else releaseWarmMic();
  }, [covered, live, stop]);

  useEffect(() => {
    if (covered) return;
    // A hold starts from wherever a click can: a microphone that failed or was refused once is asked again.
    if (hold && followHold && !disabled && !["recording", "requesting", "unsupported"].includes(rec.state)) {
      heldRef.current = true;
      onStart?.();
      void rec.start(() => heldRef.current && useUiStore.getState().voiceHold);
    } else if ((!hold || !followHold) && heldRef.current) {
      // Letting go ends a hold. The button going off doesn't, as when the model drops out: what is being said still counts.
      heldRef.current = false;
      rec.stop(!followHold);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [covered, hold, followHold, disabled]);

  useEffect(() => {
    // The key-up goes to whatever took over the window, so leaving lets go of the key: what was said stays for review.
    const endHold = () => {
      if (!heldRef.current) return;
      heldRef.current = false;
      stop();
      useUiStore.getState().setVoiceHold(false);
    };
    const onVisibility = () => { if (document.hidden) endHold(); };
    window.addEventListener("blur", endHold);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", endHold);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [stop]);

  const onCancelTranscribeRef = useRef(onCancelTranscribe);
  onCancelTranscribeRef.current = onCancelTranscribe;

  // In the prompt, Escape stops for review. In notes it discards.
  useLayoutEffect(() => {
    if (covered || (!live && !(transcribing && onCancelTranscribeRef.current))) return;
    const cancelActive = () => {
      if (live) {
        heldRef.current = false;
        useUiStore.getState().setVoiceHold(false);
        stop(!prompt || !recording);
      } else {
        onCancelTranscribeRef.current?.();
      }
    };
    escapeHandlers.add(cancelActive);
    return () => { escapeHandlers.delete(cancelActive); };
  }, [covered, live, transcribing, stop, prompt, recording]);

  const discard = () => {
    heldRef.current = false;
    useUiStore.getState().setVoiceHold(false);
    appLog("voice", "discard-button");
    stop(true);
  };

  const unsupported = rec.state === "unsupported";
  const isDisabled = disabled || unsupported;
  const holdSuffix = followHold && voiceHoldBinding ? ` (hold ${formatBinding(voiceHoldBinding)})` : "";
  const title = unsupported ? "Scarlet can’t record audio on this computer" : disabled ? disabledReason : rec.recording ? REVIEW_RECORDING : `${label}${holdSuffix}`;

  const sendKey = useShortcutsStore(s => s.bindings.chatSend);
  const sendVoice = () => {
    if (!onSend || sending || covered) return;
    onSend();
    if (recording) {
      heldRef.current = false;
      useUiStore.getState().setVoiceHold(false);
      stop();
    }
  };
  useLayoutEffect(() => {
    if (!prompt || covered || (!recording && !transcribing)) return;
    // A held talk key can start away from the box. Leave other controls and dialogs alone.
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposing(e)) return;
      const controls = e.target instanceof Element && e.target.matches(".mic-prompt");
      const space = controls && recording && e.key === " " && !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
      if (!space && (!onSend || !matchesBinding(e, sendKey))) return;
      if (!controls && e.target instanceof Element && e.target !== document.body && !e.target.matches(".composer-input textarea")) return;
      if (document.querySelector('dialog[open], [role="dialog"], [role="menu"], [data-escape-owner]:not(#conversation-panel), [data-shortcut-overlay]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      if (space) stop();
      else sendVoice();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  });
  if (prompt && (live || transcribing)) {
    return <DictationBar opening={rec.state === "requesting"} transcribing={transcribing} sending={sending}
      readLevel={readLevel} showPreview={rec.showPreview} live={!!startStream} preview={preview} interrupted={rec.streamUpdate?.type === "interrupted"}
      cancel={transcribing ? () => onCancelTranscribe?.() : discard} stop={() => stop()}
      send={onSend ? sendVoice : undefined} shortcut={formatBinding(sendKey)} />;
  }

  const previewLine = preview && <div ref={previewRef} className="mic-live-preview" aria-label="Live dictation preview">{preview}</div>;

  if (rec.recording) {
    return (
      <div className="mic-root is-bar flex-col">
        {rec.streamUpdate?.type === "interrupted"
          ? <div className="mic-live-preview" role="status">Live preview interrupted. Keep speaking.</div>
          : previewLine}
        <div className="mic-bar is-recording">
          {/* Keep Stop button first in DOM so primary focus/click targets stop, while CSS order aligns it on the right where the mic sat. */}
          <button
            ref={button}
            type="button"
            aria-label={REVIEW_RECORDING}
            aria-pressed={true}
            title={REVIEW_RECORDING}
            onClick={() => rec.stop()}
            className="mic-stop size-8 shrink-0 inline-flex items-center justify-center rounded-full transition-colors bg-bad text-white mic-voice"
          >
            <Icon name="stop" size={15} />
          </button>
          <div className="mic-bar-status">
            <span ref={barsRef} className="mic-bars" aria-hidden="true">
              {BAR_WEIGHTS.map((_, i) => <span key={i} className="mic-bar-level" />)}
            </span>
            <span className="mic-timer whitespace-nowrap text-[12px] tnum" aria-live="polite">
              {clock(rec.elapsed)}
            </span>
          </div>
          <button
            type="button"
            aria-label="Discard recording"
            title="Discard recording (Esc)"
            onClick={discard}
            className="mic-discard btn-quiet shrink-0 text-[12px] text-muted hover:text-fg"
          >
            Discard
          </button>
        </div>
      </div>
    );
  }

  if (rec.state === "requesting") {
    return (
      <div className="mic-root is-bar">
        <div className="mic-bar is-opening" role="status" aria-live="polite">
          <div className="mic-bar-status">
            <Spinner className="size-3.5 shrink-0" />
            <span className="mic-bar-label">Starting microphone…</span>
          </div>
          <button
            type="button"
            aria-label="Cancel microphone request"
            title="Cancel (Esc)"
            onClick={discard}
            className="btn-quiet shrink-0 text-[12px] text-muted hover:text-fg"
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  if (transcribing) {
    return (
      <div className="mic-root is-bar flex-col">
        {previewLine}
        <div className="mic-bar is-transcribing" role="status" aria-live="polite">
          <div className="mic-bar-status">
            <Spinner className="size-3.5 shrink-0" />
            <span className="mic-bar-title">Transcribing…</span>
          </div>
          {onCancelTranscribe && (
            <button
              type="button"
              aria-label="Cancel transcription"
              title="Cancel (Esc)"
              onClick={onCancelTranscribe}
              className="btn-quiet shrink-0 text-[12px] text-muted hover:text-fg"
            >
              Cancel
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="mic-root">
      <button
        ref={button}
        type="button"
        aria-label={label}
        aria-pressed={false}
        title={title}
        disabled={isDisabled}
        onClick={() => { onStart?.(); void rec.start(); }}
        className="size-8 shrink-0 inline-flex items-center justify-center rounded-full transition-colors disabled:opacity-40 disabled:cursor-not-allowed mic-ready"
      >
        <Icon name="mic" size={15} />
      </button>
      {rec.error && !onError && (
        <span role="alert" className="text-[12px] text-bad max-w-[260px] leading-tight [overflow-wrap:anywhere]">
          {rec.error}
        </span>
      )}
    </div>
  );
}
