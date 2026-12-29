import { useContext, useEffect, useLayoutEffect, useState } from "react";
import { ELEVENLABS_RETRY_RECORDING, LIVE_DICTATION_PATH, LIVE_DICTATION_RECORD_AGAIN, selectedLocalModel } from "@scarlet/shared";
import { IS_DESKTOP, IS_MOCK, localApi } from "../../lib/client";
import { openLiveDictation } from "../../lib/liveDictation";
import { openLocalDictation } from "../../lib/localDictation";
import { PageCovered } from "../../lib/pageVisibility";
import { readSettings } from "../../lib/settingsSaves";
import type { useSpeech } from "../../lib/speech";
import type { MicButtonProps } from "./MicButton";

/** All prompt boxes use the same live preview settings and fallback recording. */
export function useDictationMic(remote: boolean, error: string | null, speech: ReturnType<typeof useSpeech>, prompt = true) {
  const covered = useContext(PageCovered);
  const [liveDictation, setLiveDictation] = useState<"local" | { revision: string }>();
  const dictationSettingsChanged = error === LIVE_DICTATION_RECORD_AGAIN || error === ELEVENLABS_RETRY_RECORDING;
  useEffect(() => {
    // Don't start a new stream with the old consent while changed settings are still being saved.
    if (covered) { setLiveDictation(undefined); return; }
    if (!IS_DESKTOP || remote || speech.signingIn) return;
    let current = true;
    void readSettings(localApi()).then(({ settings, elevenLabsTranscription }) => {
      const { provider, elevenLabs } = settings.transcription;
      if (!current) return;
      if (provider === "whispercpp" && selectedLocalModel(settings.transcription) !== "custom") setLiveDictation("local");
      else setLiveDictation(provider === "elevenlabs" && elevenLabs?.liveDictation && elevenLabsTranscription?.liveDictationAvailable
        && elevenLabsTranscription.liveDictationRevision ? { revision: elevenLabsTranscription.liveDictationRevision } : undefined);
    }).catch(() => { if (current) setLiveDictation(undefined); });
    return () => { current = false; };
  }, [covered, remote, dictationSettingsChanged, speech.signingIn]);
  const live = !remote && !IS_MOCK ? liveDictation : undefined;
  return {
    localOnly: live === "local",
    startStream: !live ? undefined : live === "local"
      ? (prompt ? openLocalDictation : undefined)
      : (sampleRate, onUpdate) => openLiveDictation(localApi().wsUrl(LIVE_DICTATION_PATH), sampleRate, onUpdate, live.revision),
    transcribing: speech.busy,
    onCancelTranscribe: speech.cancel,
  } satisfies Partial<MicButtonProps>;
}

export function useRecordingGuard(active: boolean) {
  // Never write microphone audio to disk. A live recording or a clip still available for Retry
  // needs a decision from the editor. A transcription already in progress can finish into its draft.
  useLayoutEffect(() => {
    if (!active) return;
    const keepRecording = (event: Event) => event.preventDefault();
    window.addEventListener("beforeunload", keepRecording);
    return () => window.removeEventListener("beforeunload", keepRecording);
  }, [active]);
}
