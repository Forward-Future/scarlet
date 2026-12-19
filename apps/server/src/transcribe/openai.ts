import { open, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { removeTemporary } from "@scarlet/render";
import { newId, type TranscriptSegment, type TranscriptWord } from "@scarlet/timeline";
import { extractWav } from "../render/ffmpeg.js";
import { fallbackAdapter } from "../render/adapter.js";
import { clip } from "../logText.js";
import { readWavDataLayout } from "../util.js";
import type { TranscribeInput, TranscribeResult, TranscriptionProvider } from "./index.js";
import { LANGUAGE_SECONDS, SEAM_CONTEXT, savedWindows, speechStart } from "./seams.js";
import { dictationPrompt } from "./dictationHints.js";

const CHUNK_SECONDS = 600; // 10 minutes of 16k mono wav ≈ 19 MB, with the 16 s either side under the 25 MB API limit
/** Maximum size for uploading a dictation directly without probing or chunking (safely under OpenAI's 25 MB limit). */
const DIRECT_DICTATION_BYTES = 20 * 1024 * 1024;
/** A tenth of a second of that wav after FFmpeg's 78-byte header. The API rejects audio shorter than this. */
const SHORTEST_CHUNK_BYTES = 78 + 3200;

function audioMimeType(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".webm")) return "audio/webm";
  if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) return "audio/mp4";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  return "audio/wav";
}

/** Whether FFmpeg decoded next to nothing: a WAV header with under a tenth of a second of audio after it. */
async function emptyDecode(wav: string) {
  if ((await stat(wav)).size >= SHORTEST_CHUNK_BYTES) return false;
  return (await readFile(wav)).toString("latin1", 0, 4) === "RIFF";
}

/** Seconds of sound in a file whose container doesn't give its length, from decoding all of it once. */
async function decodedSeconds(input: TranscribeInput) {
  const wav = join(input.tmpDir, `${newId("chunk")}.wav`);
  try {
    await extractWav(input.path, wav, { audio: input.audio, signal: input.signal });
    const handle = await open(wav, "r");
    try {
      return ((await readWavDataLayout(handle))?.samples ?? 0) / 16000;
    } finally { await handle.close(); }
  } finally {
    await removeTemporary(wav);
  }
}

/**
 * Why OpenAI turned a transcription down, in words the editor can act on. Its answer is JSON written for a program, so
 * that goes to the log. The key is set in the engine's environment (OPENAI_API_KEY), not in Settings.
 */
function openaiFailure(status: number, answer: string, model: string): string {
  let error: { message?: unknown; code?: unknown; type?: unknown } | undefined;
  try { error = (JSON.parse(answer) as { error?: typeof error }).error; } catch { /* not JSON: a proxy's page, or nothing */ }
  const message = typeof error?.message === "string" ? error.message.trim() : "";
  const said = `${error?.code ?? ""} ${error?.type ?? ""} ${message}`;
  if (status === 401) return "OpenAI didn’t accept the API key: check OPENAI_API_KEY, or choose local transcription in Settings.";
  if (/insufficient_quota|exceeded your current quota/i.test(said)) return "Your OpenAI account is out of credit: add credit with OpenAI, or choose local transcription in Settings.";
  if (status === 429) return "OpenAI is getting too many requests from this key: try again in a minute.";
  if (status === 413 || /too large|maximum content size/i.test(said)) return "This audio is too large for OpenAI to transcribe: choose local transcription in Settings.";
  if (status === 404 || /model_not_found/i.test(said)) return `OpenAI doesn’t offer the model “${model}” to this key: use a key that can use it, or choose local transcription in Settings.`;
  if (status >= 500) return "OpenAI’s transcription service isn’t working right now: try again in a few minutes.";
  // Anything else OpenAI explains in words of its own, such as a language code it doesn't know.
  const own = withoutKeys(clip(message, 200));
  return own ? `OpenAI couldn’t transcribe this audio and said “${/[.!?]$/.test(own) ? own : `${own}.`}”`
    : `OpenAI couldn’t transcribe this audio (error ${status}): try again in a minute.`;
}

/** OpenAI masks most of a key it quotes back. The rest stays out of the log and the window as well. */
const withoutKeys = (text: string) => text.replace(/\bsk-[\w*-]+/g, "sk-…");

interface VerboseJson {
  language?: string;
  segments?: Array<{ start: number; end: number; text: string }>;
  words?: Array<{ word: string; start: number; end: number }>;
  text?: string;
}

/** OpenAI audio transcriptions (`whisper-1` / `gpt-4o-transcribe`) with word timestamps. */
export class OpenAIProvider implements TranscriptionProvider {
  readonly name = "openai";
  constructor(private readonly opts: { apiKey: string; model: string; language?: string; baseUrl?: string; log?: (message: string) => void }) {}

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    if (input.dialogueWindow) {
      const json = await this.call(input.path, input.language ?? this.opts.language, input);
      if (!json.words?.length) {
        const hasSpeech = json.text?.trim() || json.segments?.some(s => s.text.trim());
        const hasTranscript = typeof json.text === "string" || Array.isArray(json.segments) || Array.isArray(json.words);
        if (hasTranscript && !hasSpeech) return { language: json.language, segments: [] };
        throw new Error("First-cut scans require an OpenAI model that returns word timestamps.");
      }
      return { language: json.language, segments: toSegments(json, 0) };
    }
    if (input.dictation) {
      const info = await stat(input.path).catch(() => undefined);
      // OpenAI natively accepts WebM/M4A/OGG/MP3/WAV up to 25 MB. Sending short dictations directly
      // skips ffprobe and repeated FFmpeg decodes, and avoids inflating compressed speech into PCM.
      if (info && info.size > 0 && info.size <= DIRECT_DICTATION_BYTES) {
        const json = await this.call(input.path, input.language ?? this.opts.language, input);
        return { language: json.language, segments: toSegments(json, 0) };
      }
    }
    const { checkpoint } = input;
    const segments = [...(checkpoint?.result.segments ?? [])];
    let language = checkpoint?.result.language;
    let duration = input.duration || (await fallbackAdapter.probeMedia(input.path)).duration;
    // A file can leave its length out (a voice note a browser recorded to WebM): its decoded sound says how long it is.
    if (!(duration > 0)) duration = await decodedSeconds(input);
    const length = duration > 0 ? duration : 1;
    const windows = savedWindows(checkpoint?.through ?? 0, (through, chunk) => {
      checkpoint?.save(through, { language, segments: chunk }, through / length);
      segments.push(...chunk);
    }, checkpoint?.result.segments);
    let guess: string | undefined;
    // Send only the audio track, including for small videos and screen recordings. Each chunk is heard SEAM_CONTEXT
    // past both of its ends, and chunks hand over at a word both read (seams.ts): OpenAI's Whisper finishes a sentence
    // cut off at the end of the audio it is sent with a word nobody said, as the local one does.
    for (let from = checkpoint?.through ?? 0; from < length;) {
      input.signal?.throwIfAborted();
      const seam = Math.min(from + CHUNK_SECONDS, length);
      const readFrom = Math.max(0, from - SEAM_CONTEXT), readTo = seam < length ? seam + SEAM_CONTEXT : seam;
      const out = join(input.tmpDir, `${newId("chunk")}.wav`);
      try {
        // A file can run past its audio. A later chunk that starts there holds no speech, and uploading it would
        // fail the whole transcript or send again what the chunk before it read.
        let chunk: TranscriptSegment[] = [];
        let heard = from === 0;
        if (!heard) {
          await extractWav(input.path, out, {
            start: from,
            duration: Math.min(1, seam - from),
            audio: input.audio,
            signal: input.signal,
          });
          heard = !await emptyDecode(out);
        }
        if (heard) {
          await extractWav(input.path, out, {
            start: readFrom,
            duration: readTo - readFrom,
            audio: input.audio,
            signal: input.signal,
          });
          const asked = input.language ?? this.opts.language;
          const json = await this.call(out, asked, input);
          chunk = toSegments(json, readFrom);
          // Named over music or silence, the language is a guess. A later chunk somebody speaks early in names it.
          guess ??= json.language;
          if (asked || speechStart(chunk) < readFrom + LANGUAGE_SECONDS) language ??= json.language;
        }
        if (seam >= length) language ??= guess;
        input.signal?.throwIfAborted();
        const saved = windows.add(chunk, from, seam, seam >= length);
        input.onProgress?.(saved / length);
        from = seam;
      } finally {
        await removeTemporary(out);
      }
    }
    return { language, segments };
  }

  private async call(path: string, language: string | undefined, { signal, beforeUpload, dialogueWindow, dictation }: TranscribeInput): Promise<VerboseJson> {
    const fd = new FormData();
    const name = path.split(/[\\/]/).pop() ?? "audio";
    fd.append("file", new Blob([await readFile(path, { signal })], { type: audioMimeType(path) }), name);
    fd.append("model", this.opts.model);
    const dictationOnly = !!dictation && !dialogueWindow;
    const supportsVerbose = this.opts.model === "whisper-1" || this.opts.model.startsWith("whisper-");
    if (dictationOnly && !supportsVerbose) {
      fd.append("response_format", "json");
    } else {
      fd.append("response_format", "verbose_json");
      if (!dictationOnly) fd.append("timestamp_granularities[]", "word");
      fd.append("timestamp_granularities[]", "segment");
    }
    if (language) fd.append("language", language);
    if (dialogueWindow?.prompt) fd.append("prompt", dialogueWindow.prompt);
    else if (dictationOnly) fd.append("prompt", dictationPrompt(language));
    beforeUpload?.();
    const res = await fetch(`${this.opts.baseUrl ?? "https://api.openai.com/v1"}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.opts.apiKey}` },
      body: fd,
      signal,
    }).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      const cause = (error as { cause?: unknown }).cause;
      this.opts.log?.(`[transcribe] couldn’t reach OpenAI: ${error}${cause ? ` (${cause})` : ""}`);
      throw new Error("Scarlet couldn’t reach OpenAI: check your internet connection, then try again.");
    });
    if (!res.ok) {
      const answer = await res.text();
      this.opts.log?.(`[transcribe] OpenAI answered ${res.status}: ${withoutKeys(clip(answer, 500))}`);
      throw new Error(openaiFailure(res.status, answer, this.opts.model));
    }
    return (await res.json()) as VerboseJson;
  }
}

/** Build word-timed segments from verbose_json, offsetting all times by `offset` seconds. */
export function toSegments(json: VerboseJson, offset: number): TranscriptSegment[] {
  const words: TranscriptWord[] = (json.words ?? []).map((w) => ({
    text: w.word.trim(),
    start: Math.max(0, w.start + offset),
    end: Math.max(0, w.end + offset),
  }));
  const rawSegments = json.segments?.length
    ? json.segments
    : [{ start: json.words?.[0]?.start ?? 0, end: json.words?.at(-1)?.end ?? 0, text: json.text ?? "" }];
  const out: TranscriptSegment[] = [];
  let wi = 0;
  for (const s of rawSegments) {
    const start = s.start + offset;
    const end = s.end + offset;
    const segWords: TranscriptWord[] = [];
    while (wi < words.length && words[wi]!.start < end - 1e-3) {
      segWords.push(words[wi]!);
      wi++;
    }
    out.push({ id: newId("seg"), start, end: Math.max(start, end), text: s.text.trim(), words: segWords });
  }
  // Any trailing words (rounding) go on the last segment.
  if (wi < words.length && out.length) out[out.length - 1]!.words.push(...words.slice(wi));
  return out;
}
