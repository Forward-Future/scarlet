import { localApi } from "./client";
import { encodeWav16k, voiceLevel, type StartRecorderStream } from "./recorder";

// Whisper needs context to revise a phrase. Read a rolling window with at most one
// preview in flight, never queue stale ones. The recorder retains the full take.
const WINDOW_SECONDS = 12;
const FIRST_SECONDS = 0.85;
const INTERVAL_SECONDS = 0.65;

export const openLocalDictation: StartRecorderStream = (rate, update) => {
  const client = localApi();
  const chunks: Float32Array[] = [];
  const controller = new AbortController();
  let samples = 0, elapsed = 0, lastVoice = 0;
  let next = FIRST_SECONDS;
  let reading = false, closed = false, visible = false, readTail = false;
  const close = () => { closed = true; chunks.length = 0; };

  async function preview() {
    reading = true;
    const started = elapsed;
    try {
      const audio = encodeWav16k(chunks, rate);
      const { text } = await client.speechToText(audio, { signal: controller.signal, local: "preview" });
      if (!closed && text) update({ type: "preview", text });
    } catch {
      // Preview is optional. A recording that couldn't be previewed still gets a full reading.
      if (!closed) update({ type: "interrupted" });
      close();
    } finally {
      reading = false;
      // On slower machines leave breathing room between readings.
      next = Math.max(started + INTERVAL_SECONDS, elapsed + (elapsed - started) * 0.5);
    }
  }

  return {
    showPreview(show) {
      visible = show;
      if (visible && !closed && !reading && lastVoice && elapsed >= FIRST_SECONDS) void preview();
    },
    write(chunk) {
      if (closed) return;
      chunks.push(chunk);
      samples += chunk.length;
      elapsed += chunk.length / rate;
      while (chunks.length > 1 && samples > rate * WINDOW_SECONDS) samples -= chunks.shift()!.length;
      if (voiceLevel(chunk) > 0) {
        lastVoice = elapsed;
        readTail = false;
      }
      if (reading || !lastVoice || readTail) return;
      // A hidden preview needs just one reading after speech pauses. At this
      // point the engine can trim the tail to the same samples as the final.
      const quiet = elapsed - lastVoice;
      if (quiet >= 0.8 && (visible || elapsed <= WINDOW_SECONDS)) {
        readTail = true;
        void preview();
      } else if (visible && elapsed >= next && quiet < 0.45) void preview();
    },
    async finish() {
      // Let an identical in-flight reading finish. The engine verifies the complete audio
      // before reusing it. Returning no live text always requests that final check.
      close();
      return undefined;
    },
    cancel() {
      close();
      controller.abort();
    },
  };
};
