import { ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING, ELEVENLABS_SIGN_IN_REQUIRED,
  LIVE_DICTATION_RECORD_AGAIN, LIVE_DICTATION_SETTINGS_CHANGED, ScarletApiError, type LiveDictationEvent } from "@scarlet/shared";
import { encodePcm16k, type RecorderStream, type RecorderStreamUpdate } from "./recorder";

const MAX_BUFFERED_AUDIO_BYTES = 192_000;

/** Keep enough audio for the handshake. If the stream fails, the normal recording is still available. */
export function openLiveDictation(url: string, sampleRate: number, onUpdate: (update: RecorderStreamUpdate) => void,
  initialConnection?: string): RecorderStream | undefined {
  let socket: WebSocket;
  try {
    // A different window can switch workspaces while microphone access is pending.
    const endpoint = new URL(url);
    if (initialConnection !== undefined) endpoint.searchParams.set("elevenLabsConnection", initialConnection);
    socket = new WebSocket(endpoint.href);
  } catch {
    onUpdate({ type: "interrupted" });
    return {
      connection: () => initialConnection,
      write() {},
      async finish() { return undefined; },
      cancel() {},
    };
  }

  const pending: ArrayBuffer[] = [];
  let pendingBytes = 0;
  let ready = false;
  let finishing = false;
  let settled = false;
  let connection = initialConnection;
  let terminalError: ScarletApiError | undefined;
  let sendingAudio = false;
  let resolveText!: (text: string | undefined) => void;
  const result = new Promise<string | undefined>(resolve => { resolveText = resolve; });
  const startupTimeout = window.setTimeout(fail, 6000);
  let finishTimeout: number | undefined;

  function settle(update: RecorderStreamUpdate, text?: string) {
    if (settled) return;
    settled = true;
    pending.length = 0;
    window.clearTimeout(startupTimeout);
    window.clearTimeout(finishTimeout);
    if (socket.readyState < WebSocket.CLOSING) socket.close();
    resolveText(text);
    onUpdate(update);
  }
  function cancel() {
    settle(null);
  }
  function fail() {
    settle(finishing ? null : { type: "interrupted" });
  }
  function send(message: string | ArrayBuffer) {
    if (settled) return;
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_BUFFERED_AUDIO_BYTES) {
      fail();
      return;
    }
    try { socket.send(message); } catch { fail(); }
  }
  function commit() {
    if (sendingAudio) send("finish");
    else cancel();
  }

  socket.onmessage = ({ data }) => {
    if (settled) return;
    try {
      const event = JSON.parse(data) as LiveDictationEvent;
      if (event.type === "connection" && typeof event.revision === "string") {
        connection = event.revision;
      } else if (event.type === "ready" && !ready) {
        ready = true;
        window.clearTimeout(startupTimeout);
        for (const chunk of pending) send(chunk);
        pending.length = 0;
        pendingBytes = 0;
        if (finishing && !settled) commit();
      } else if (event.type === "preview" && typeof event.text === "string") {
        onUpdate({ type: "preview", text: event.text });
      } else if (event.type === "done" && finishing && typeof event.text === "string") {
        settle(null, event.text);
      } else if (event.type === "sign-in-required") {
        terminalError = new ScarletApiError(400, ELEVENLABS_SIGN_IN_REQUIRED, "ElevenLabs couldn’t authorize transcription.");
        fail();
      } else if (event.type === "connection-changed") {
        terminalError = new ScarletApiError(409, ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING);
        fail();
      } else if (event.type === "settings-changed") {
        terminalError = new ScarletApiError(409, LIVE_DICTATION_SETTINGS_CHANGED, LIVE_DICTATION_RECORD_AGAIN);
        settle(null);
      }
    } catch {
      fail();
    }
  };
  socket.onclose = fail;
  socket.onerror = fail;

  return {
    connection: () => connection,
    write(chunk) {
      if (settled || finishing) return;
      const audio = encodePcm16k(chunk, sampleRate);
      if (!audio.byteLength) return;
      sendingAudio = true;
      if (ready) send(audio);
      else {
        pendingBytes += audio.byteLength;
        if (pendingBytes > MAX_BUFFERED_AUDIO_BYTES) fail();
        else pending.push(audio);
      }
    },
    async finish(signal) {
      if (signal.aborted) {
        cancel();
        return;
      }
      if (!settled && !finishing) {
        signal.addEventListener("abort", cancel, { once: true });
        finishing = true;
        finishTimeout = window.setTimeout(fail, 5000);
        if (ready) commit();
      }
      try {
        const text = await result;
        if (terminalError && !signal.aborted) throw terminalError;
        return text;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    cancel,
  };
}
