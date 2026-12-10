import { useCallback, useRef, useState } from "react";
import { ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_SIGN_IN_REQUIRED, LIVE_DICTATION_SETTINGS_CHANGED, ScarletApiError } from "@scarlet/shared";
import { appLog, errorName } from "./appLog";
import { api, errorMessage } from "./client";
import type { RecorderResult } from "./recorder";

/**
 * Push-to-talk → text. Records with MicButton, transcribes through the
 * engine's /speech route, then hands the text to `onText`.
 * Supports aborting an in-flight transcription and retrying the last failed clip.
 */
export function useSpeech(onText: (text: string, recording: RecorderResult) => void | Promise<void>, onError: (message: string) => void) {
  const [busy, setBusy] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [signInRequired, setSignInRequired] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const lastFailed = useRef<RecorderResult | null>(null);

  const clearRetry = useCallback(() => {
    lastFailed.current = null;
    setCanRetry(false);
    setSignInRequired(false);
  }, []);

  const cancel = useCallback(() => {
    const active = controller.current;
    if (active && !active.signal.aborted) {
      active.abort(new DOMException("Cancelled", "AbortError"));
    }
  }, []);

  const handle = async (recording: RecorderResult) => {
    const client = api;
    const ac = new AbortController();
    controller.current = ac;
    lastFailed.current = null;
    setCanRetry(false);
    setSignInRequired(false);
    setBusy(true);
    const started = performance.now();
    let heard: string | undefined;
    try {
      const live = recording.liveText ? await recording.liveText(ac.signal) : undefined;
      ac.signal.throwIfAborted();
      const connection = recording.liveConnection?.();
      const text = live ?? (await client.speechToText(recording.blob, {
        signal: ac.signal, ...(connection !== undefined && { elevenLabsConnection: connection }),
      })).text;
      ac.signal.throwIfAborted();
      const clean = heard = text.trim();
      // How long it took and how much came back, never the words.
      appLog("voice", clean ? "transcribed" : "transcribed-empty", { ms: Math.round(performance.now() - started), bytes: recording.blob.size, chars: clean.length });
      if (!clean) throw new Error("Didn't catch that. Try again, or type it.");
      await onText(clean, recording);
    } catch (e) {
      if (ac.signal.aborted) {
        appLog("voice", "transcribe-cancelled", { ms: Math.round(performance.now() - started), bytes: recording.blob.size });
        return;
      }
      // A failure after the words came back is the send's, and the message box logs it.
      if (heard === undefined) {
        appLog("voice", "transcribe-failed", { ms: Math.round(performance.now() - started), bytes: recording.blob.size, name: errorName(e) }, { level: "warn" });
        // Keep the recorded clip for one-click retry on transient/provider errors (not when the recording held no speech).
        const code = e instanceof ScarletApiError ? e.code : undefined;
        if (code !== "no_speech" && code !== LIVE_DICTATION_SETTINGS_CHANGED) {
          const expired = code === ELEVENLABS_SIGN_IN_REQUIRED;
          const reconnecting = expired || code === ELEVENLABS_CONNECTION_CHANGED;
          // A later retry can discover the workspace changed after the live session was already dropped.
          lastFailed.current = {
            ...recording, liveText: undefined, liveConnection: reconnecting ? undefined : recording.liveConnection,
          };
          setCanRetry(true);
          setSignInRequired(expired);
        }
      }
      onError(errorMessage(e));
    } finally {
      if (controller.current === ac) controller.current = null;
      setBusy(false);
    }
  };

  const retry = async () => {
    const saved = lastFailed.current;
    if (!saved || controller.current || signInRequired || signingIn) return;
    await handle(saved);
  };

  const signInAgain = async () => {
    if (!signInRequired || signingIn) return;
    setSigningIn(true);
    onError("Finish signing in in your browser.");
    try {
      await api.connectElevenLabs();
      setSignInRequired(false);
      onError("ElevenLabs is connected. Retry to transcribe your recording.");
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setSigningIn(false);
    }
  };

  return { busy, handle, cancel, canRetry, retry, clearRetry, signInRequired, signingIn, signInAgain };
}
