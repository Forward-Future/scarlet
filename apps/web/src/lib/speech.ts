import { useCallback, useRef, useState } from "react";
import { ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING, ELEVENLABS_SIGN_IN_REQUIRED, LIVE_DICTATION_RECORD_AGAIN,
  LIVE_DICTATION_SETTINGS_CHANGED, ScarletApiError } from "@scarlet/shared";
import { appLog, errorName } from "./appLog";
import { api, errorMessage, localApi } from "./client";
import type { RecorderResult } from "./recorder";

/**
 * Push-to-talk → text. Records with MicButton, transcribes through the
 * engine's /speech route, then hands the text to `onText`.
 * Supports aborting an in-flight transcription and retrying the last failed clip.
 */
export function useSpeech(onText: (text: string, recording: RecorderResult) => void | Promise<void>, onError: (message: string) => void, target = api) {
  const [busy, setBusy] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [signInRequired, setSignInRequired] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const controller = useRef<AbortController | null>(null);
  // A retry can run after the editor has opened a different draft. Keep the original destination with the clip.
  const lastFailed = useRef<{ recording: RecorderResult; refreshWorkspace: boolean; deliver: typeof onText } | null>(null);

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

  const handle = async (recording: RecorderResult, refreshWorkspace = false, deliver = onText) => {
    const client = recording.localOnly ? localApi() : target;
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
      let connection = recording.liveConnection?.();
      if (live === undefined && refreshWorkspace && connection !== undefined) {
        const { settings, elevenLabsTranscription } = await client.settings();
        ac.signal.throwIfAborted();
        const current = elevenLabsTranscription?.liveDictationRevision;
        if (settings.transcription.provider !== "elevenlabs" || !settings.transcription.elevenLabs?.liveDictation ||
          (current && connection.split("/", 1)[0] !== current.split("/", 1)[0])) {
          throw new ScarletApiError(409, LIVE_DICTATION_SETTINGS_CHANGED, LIVE_DICTATION_RECORD_AGAIN);
        }
        if (!current) throw new ScarletApiError(409, ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING);
        // The editor chose Retry for the new workspace. Keep the original consent revision and bind the upload to this connection.
        connection = current;
        recording = { ...recording, liveConnection: () => current };
        refreshWorkspace = false;
      }
      const text = live ?? (await client.speechToText(recording.blob, {
        signal: ac.signal, ...(recording.localOnly && { local: "final" as const }), ...(connection !== undefined && { elevenLabsConnection: connection }),
      })).text;
      ac.signal.throwIfAborted();
      const clean = heard = text.trim();
      // How long it took and how much came back, never the words.
      appLog("voice", clean ? "transcribed" : "transcribed-empty", { ms: Math.round(performance.now() - started), bytes: recording.blob.size, chars: clean.length });
      if (!clean) throw new Error("Didn't catch that. Try again, or type it.");
      await deliver(clean, recording);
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
          // A later retry can discover the workspace changed after the live session was already dropped.
          lastFailed.current = {
            deliver,
            recording: { ...recording, liveText: undefined },
            refreshWorkspace: refreshWorkspace || expired || code === ELEVENLABS_CONNECTION_CHANGED,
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
    await handle(saved.recording, saved.refreshWorkspace, saved.deliver);
  };

  const signInAgain = async () => {
    if (!signInRequired || signingIn) return;
    setSigningIn(true);
    onError("Finish signing in in your browser.");
    try {
      await target.connectElevenLabs();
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
