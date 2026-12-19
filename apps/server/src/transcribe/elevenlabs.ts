import { open } from "node:fs/promises";
import { join } from "node:path";
import type { ElevenLabs } from "@elevenlabs/elevenlabs-js";
import { removeTemporary } from "@scarlet/render";
import { canonicalTranscriptionLanguage, otherTranscriptionLanguages, type ServerSettings } from "@scarlet/shared";
import { newId, type TranscriptAudioEvent, type TranscriptSegment, type TranscriptWord } from "@scarlet/timeline";
import { extractWav } from "../render/ffmpeg.js";
import { readWavDataLayout } from "../util.js";
import type { TranscribeInput, TranscribeResult, TranscriptionProvider } from "./index.js";

type Options = NonNullable<ServerSettings["transcription"]["elevenLabs"]>;

const MAX_SECONDS = 10 * 60 * 60;
const TOO_LONG = "ElevenLabs accepts recordings up to 10 hours. Choose local transcription for this recording.";

export class ElevenLabsAuthorizationError extends Error {
  constructor(readonly browserSignIn: boolean) {
    super(browserSignIn ? "ElevenLabs couldn’t authorize transcription."
      : "ElevenLabs couldn’t authorize transcription. Check the API key and its permissions.");
  }
}

export class ElevenLabsProvider implements TranscriptionProvider {
  readonly name = "elevenlabs";

  constructor(private readonly config: { apiKey: string; browserSignIn?: boolean; model: string; language?: string; options?: Options }) {}

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    if (input.checkpoint && input.checkpoint.through > 0) return input.checkpoint.result;
    if ((input.duration ?? 0) > MAX_SECONDS) throw new Error(TOO_LONG);

    // A speaker index can change from page to page, so only full recordings get speaker labels.
    const fullRecording = !input.dictation && !input.dialogueWindow;
    const diarize = fullRecording && this.config.options?.labelSpeakers !== false;
    const speakerSource = fullRecording && !diarize ? "disabled" : undefined;
    const alreadyDecoded = !!input.dialogueWindow;
    const wav = alreadyDecoded ? input.path : input.keepWavAt ?? join(input.tmpDir, newId("recording") + ".wav");
    try {
      if (!alreadyDecoded) await extractWav(input.path, wav, { signal: input.signal, audio: input.audio, onCutShort: input.onCutShort });
      const handle = await open(wav, "r");
      let duration: number;
      try {
        const layout = await readWavDataLayout(handle, { requireSampleRate: 16000 });
        if (!layout) throw new Error("Scarlet couldn’t prepare the audio for ElevenLabs.");
        duration = layout.samples / 16000;
      } finally {
        await handle.close();
      }
      if (duration < .1) return { segments: [], speakerSource };
      if (duration > MAX_SECONDS) throw new Error(TOO_LONG);

      const result = await this.convert(wav, input, { tagAudioEvents: fullRecording, diarize });
      if (speakerSource) result.speakerSource = speakerSource;
      input.signal?.throwIfAborted();
      input.checkpoint?.save(duration, result, 1);
      input.onProgress?.(1);
      return result;
    } finally {
      if (!alreadyDecoded && !input.keepWavAt) await removeTemporary(wav);
    }
  }

  private async convert(path: string, input: TranscribeInput, { tagAudioEvents, diarize }: { tagAudioEvents: boolean; diarize: boolean }): Promise<TranscribeResult> {
    // The SDK initializes every service it supports. Keep it out of startup and local transcription.
    const { ElevenLabsClient, ElevenLabsError } = await import("@elevenlabs/elevenlabs-js");
    input.signal?.throwIfAborted();
    const { apiKey, model, options } = this.config;
    const language = input.language ?? this.config.language;
    const secondaryLanguages = otherTranscriptionLanguages(options?.secondaryLanguages, language);
    const inferSpeakerNames = diarize && !!options?.inferSpeakerNames;
    const client = new ElevenLabsClient({
      apiKey,
      maxRetries: 0,
      fetch: (url, init) => {
        input.beforeUpload?.();
        input.signal?.throwIfAborted();
        return fetch(url, init);
      },
    });
    try {
      const response = await client.speechToText.convert({
        file: { path, filename: "recording.wav", contentType: "audio/wav" },
        modelId: model,
        languageCode: language === "auto" ? undefined : language,
        secondaryLanguageCodes: secondaryLanguages.length ? secondaryLanguages : undefined,
        numbersFormat: input.dialogueWindow || options?.numbersFormat === "auto" ? undefined : options?.numbersFormat,
        keyterms: options?.keyterms?.length ? options.keyterms : undefined,
        timestampsGranularity: "word",
        tagAudioEvents,
        diarize,
        inferSpeakerNames,
        noVerbatim: !!input.dictation,
      }, { abortSignal: input.signal, timeoutInSeconds: input.dictation ? 90 : 1800 });
      if (!("words" in response) || !Array.isArray(response.words)) throw new Error("ElevenLabs didn’t return word timings.");
      return readTranscript(response, diarize, inferSpeakerNames);
    } catch (error) {
      input.signal?.throwIfAborted();
      if (!(error instanceof ElevenLabsError)) throw error;
      // Provider error bodies can contain transcript content. Use the status alone in user-visible errors and logs.
      const status = error.statusCode;
      if (status === 401 || status === 403) throw new ElevenLabsAuthorizationError(!!this.config.browserSignIn);
      if (status === 402) throw new Error("ElevenLabs needs more credits to transcribe this recording.");
      if (status === 413) throw new Error("The audio is too large for ElevenLabs. Choose local transcription for this recording.");
      if (status === 429) throw new Error("ElevenLabs reached its request limit. Try again in a minute.");
      if (status === 400 || status === 422) throw new Error("ElevenLabs rejected the transcription settings. Check the language, spelling hints, and model configuration.");
      throw new Error(status ? `ElevenLabs transcription service error (${status}).` : "The connection to ElevenLabs timed out.");
    }
  }
}

function readTranscript(response: ElevenLabs.SpeechToTextChunkResponseModel, diarize: boolean, inferSpeakerNames: boolean): TranscribeResult {
  const segments: TranscriptSegment[] = [];
  const audioEvents: TranscriptAudioEvent[] = [];
  const speakers = new Map<string, number>();
  const speakerNames = inferSpeakerNames ? response.speakerNames : undefined;
  let words: TranscriptWord[] = [];
  let text = "";
  let space = "";
  let currentSpeaker: string | undefined;
  const flush = () => {
    const first = words[0];
    if (!first) return;
    segments.push({ id: newId("seg"), text: text.trim(), start: first.start,
      end: words.at(-1)!.end, speaker: first.speaker, words });
    words = [];
    text = "";
  };
  for (const token of response.words) {
    if (token.type === "spacing") {
      space += token.text;
      continue;
    }
    const { start, end } = token;
    const speakerId = diarize ? token.speakerId : undefined;
    const spoken = token.text.trim();
    if (!spoken || start === undefined || end === undefined || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) continue;
    if (token.type === "audio_event") {
      audioEvents.push({ text: spoken, start, end });
      continue;
    }
    if (token.type !== "word") continue;
    if (speakerId !== currentSpeaker || words.length >= 48) flush();
    currentSpeaker = speakerId;
    if (speakerId && !speakers.has(speakerId)) speakers.set(speakerId, speakers.size + 1);
    const detectedSpeaker = speakerId ? speakers.get(speakerId) : undefined;
    const speaker = detectedSpeaker === undefined ? undefined
      : (speakerId && speakerNames && Object.hasOwn(speakerNames, speakerId) ? speakerNames[speakerId]?.trim() : undefined)
        || `Speaker ${detectedSpeaker}`;
    words.push({ text: spoken, start, end, speaker, detectedSpeaker,
      confidence: Number.isFinite(token.logprob) ? Math.min(1, Math.exp(token.logprob)) : undefined });
    text += space + token.text;
    space = "";
  }
  flush();
  if (!segments.length && response.words.some(word => word.type === "word" && word.text.trim())) {
    throw new Error("ElevenLabs returned speech without usable word timings.");
  }
  // The local transcription, alignment and dialogue tools know a language by its two-letter code, where it has one.
  const language = canonicalTranscriptionLanguage(response.languageCode);
  return { segments, language, ...(speakers.size && { speakerSource: "provider" }),
    ...(audioEvents.length && { audioEvents }) };
}
