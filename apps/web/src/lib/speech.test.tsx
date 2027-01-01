// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_SIGN_IN_REQUIRED, LIVE_DICTATION_RECORD_AGAIN, LIVE_DICTATION_SETTINGS_CHANGED, ScarletApiError } from "@scarlet/shared";
import { flushAppLog, startAppLog, stopAppLog } from "./appLog";
import { api, localApi } from "./client";
import { buildDb } from "./mock/fixtures";
import type { RecorderResult } from "./recorder";
import { useSpeech } from "./speech";

const recording: RecorderResult = { blob: new Blob(["voice"], { type: "audio/webm" }), seconds: 2, mimeType: "audio/webm" };
const defaults = buildDb().settings;
const liveSettings = (revision: string) => ({
  settings: { ...defaults, transcription: { ...defaults.transcription, provider: "elevenlabs" as const, elevenLabs: { liveDictation: true } } },
  elevenLabsTranscription: { models: [], canSignIn: true, connection: "browser" as const, liveDictationRevision: revision },
});
const heard = vi.fn<(text: string, recording: RecorderResult) => void | Promise<void>>();
const failed = vi.fn<(message: string) => void>();
let speech: ReturnType<typeof useSpeech>;
let root: Root;

function Listener() {
  speech = useSpeech(heard, failed);
  return null;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  heard.mockReset();
  failed.mockReset();
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Listener />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("turns a recording into text, trimmed, and is busy until the text has been handed over", async () => {
  let answer!: (response: { text: string }) => void;
  const send = vi.spyOn(api, "speechToText").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  let handed!: () => void;
  heard.mockImplementation(() => new Promise<void>(resolve => { handed = resolve; }));
  let done!: Promise<void>;
  await act(async () => { done = speech.handle(recording); });
  expect(speech.busy).toBe(true);
  expect(send).toHaveBeenCalledExactlyOnceWith(recording.blob, { signal: expect.any(AbortSignal) });
  await act(async () => { answer({ text: "  cut the first minute \n" }); });
  expect(heard).toHaveBeenCalledExactlyOnceWith("cut the first minute", recording);
  // Still busy while the message is being sent.
  expect(speech.busy).toBe(true);
  await act(async () => { handed(); await done; });
  expect(speech.busy).toBe(false);
  expect(failed).not.toHaveBeenCalled();
});

it("says it didn't catch that when nothing was said, and sends nothing", async () => {
  vi.spyOn(api, "speechToText").mockResolvedValue({ text: "   " });
  await act(() => speech.handle(recording));
  expect(heard).not.toHaveBeenCalled();
  expect(failed).toHaveBeenCalledExactlyOnceWith("Didn't catch that. Try again, or type it.");
  expect(speech.busy).toBe(false);
});

it("aborts live finalization before it can upload the recording or hand over late words", async () => {
  const send = vi.spyOn(api, "speechToText").mockResolvedValue({ text: "Words from recorded audio" });
  let finish!: (text: string | undefined) => void;
  const liveText = vi.fn<NonNullable<RecorderResult["liveText"]>>()
    .mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  let run!: Promise<void>;
  await act(async () => { run = speech.handle({ ...recording, liveText }); });
  expect(speech.busy).toBe(true);
  await act(async () => {
    speech.cancel();
    finish("Late words");
    await run;
  });
  expect(liveText.mock.calls[0]![0].aborted).toBe(true);
  expect(send).not.toHaveBeenCalled();
  expect(heard).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
  expect(speech.busy).toBe(false);
});

it("binds an automatic fallback to its live connection and lets an explicit retry use the current one", async () => {
  const send = vi.spyOn(api, "speechToText")
    .mockRejectedValueOnce(new ScarletApiError(409, ELEVENLABS_CONNECTION_CHANGED, "The ElevenLabs connection changed."))
    .mockResolvedValueOnce({ text: "Keep the last sentence." });
  vi.spyOn(api, "settings").mockResolvedValue(liveSettings("2/browser:456"));
  await act(() => speech.handle({ ...recording, liveText: async () => undefined, liveConnection: () => "2/browser:123" }));
  expect(send).toHaveBeenLastCalledWith(recording.blob, { signal: expect.any(AbortSignal), elevenLabsConnection: "2/browser:123" });
  expect(speech.canRetry).toBe(true);
  expect(speech.signInRequired).toBe(false);
  await act(() => speech.retry());
  expect(send).toHaveBeenLastCalledWith(recording.blob, { signal: expect.any(AbortSignal), elevenLabsConnection: "2/browser:456" });
});

it.each(["live connection", "recorded fallback"])("drops the recording when consent is revoked during %s", async mode => {
  const revoked = new ScarletApiError(409, LIVE_DICTATION_SETTINGS_CHANGED, LIVE_DICTATION_RECORD_AGAIN);
  const send = vi.spyOn(api, "speechToText").mockRejectedValue(revoked);
  const liveText = mode === "live connection" ? vi.fn().mockRejectedValue(revoked) : vi.fn().mockResolvedValue(undefined);
  await act(() => speech.handle({ ...recording, liveText, liveConnection: () => "2/environment" }));
  expect(failed).toHaveBeenCalledWith(LIVE_DICTATION_RECORD_AGAIN);
  expect(heard).not.toHaveBeenCalled();
  expect(speech.canRetry).toBe(false);
  await act(() => speech.retry());
  expect(send).toHaveBeenCalledTimes(mode === "live connection" ? 0 : 1);
});

it("keeps the policy guard when retrying a transient live fallback error", async () => {
  const send = vi.spyOn(api, "speechToText").mockRejectedValueOnce(new Error("Connection interrupted."))
    .mockRejectedValueOnce(new ScarletApiError(409, LIVE_DICTATION_SETTINGS_CHANGED, LIVE_DICTATION_RECORD_AGAIN));
  await act(() => speech.handle({ ...recording, liveText: async () => undefined, liveConnection: () => "2/environment" }));
  expect(speech.canRetry).toBe(true);
  await act(() => speech.retry());
  expect(send).toHaveBeenLastCalledWith(recording.blob, { signal: expect.any(AbortSignal), elevenLabsConnection: "2/environment" });
  expect(speech.canRetry).toBe(false);
});

it.each([ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_SIGN_IN_REQUIRED])("releases an old connection after a transient failure followed by %s", async code => {
  const send = vi.spyOn(api, "speechToText")
    .mockRejectedValueOnce(new Error("Connection interrupted."))
    .mockRejectedValueOnce(new ScarletApiError(409, code, "Reconnect."))
    .mockResolvedValueOnce({ text: "Recovered words." });
  vi.spyOn(api, "settings").mockResolvedValue(liveSettings("2/browser:456"));
  const signIn = vi.spyOn(api, "connectElevenLabs").mockResolvedValue({ models: [], connection: "browser", canSignIn: true });
  const liveText = vi.fn().mockResolvedValue(undefined);
  await act(() => speech.handle({ ...recording, liveText, liveConnection: () => "2/browser:123" }));
  await act(() => speech.retry());
  expect(send).toHaveBeenLastCalledWith(recording.blob, { signal: expect.any(AbortSignal), elevenLabsConnection: "2/browser:123" });
  expect(speech.signInRequired).toBe(code === ELEVENLABS_SIGN_IN_REQUIRED);
  if (speech.signInRequired) {
    await act(() => speech.signInAgain());
    expect(signIn).toHaveBeenCalledOnce();
  }
  expect(send).toHaveBeenCalledTimes(2);
  await act(() => speech.retry());
  expect(send).toHaveBeenLastCalledWith(recording.blob, { signal: expect.any(AbortSignal), elevenLabsConnection: "2/browser:456" });
  expect(liveText).toHaveBeenCalledOnce();
  expect(heard).toHaveBeenCalledExactlyOnceWith("Recovered words.", expect.objectContaining({ blob: recording.blob }));
  expect(speech.canRetry).toBe(false);
});

it("does not upload on Retry after a workspace switch if the live consent revision changed", async () => {
  const send = vi.spyOn(api, "speechToText")
    .mockRejectedValueOnce(new Error("Connection interrupted."))
    .mockRejectedValueOnce(new ScarletApiError(409, ELEVENLABS_CONNECTION_CHANGED, "Reconnect."));
  vi.spyOn(api, "settings").mockResolvedValue(liveSettings("4/browser:456"));
  await act(() => speech.handle({ ...recording, liveText: async () => undefined, liveConnection: () => "2/browser:123" }));
  await act(() => speech.retry());
  expect(speech.canRetry).toBe(true);
  await act(() => speech.retry());
  expect(send).toHaveBeenCalledTimes(2);
  expect(failed).toHaveBeenLastCalledWith(LIVE_DICTATION_RECORD_AGAIN);
  expect(speech.canRetry).toBe(false);
});

it("reports why when the engine can't transcribe, or when the text can't be sent", async () => {
  const send = vi.spyOn(api, "speechToText").mockRejectedValue(new Error("Speech model is still downloading"));
  await act(() => speech.handle(recording));
  expect(failed).toHaveBeenLastCalledWith("Speech model is still downloading");
  send.mockResolvedValue({ text: "zoom in here" });
  heard.mockRejectedValue(new Error("Scarlet is offline"));
  await act(() => speech.handle(recording));
  expect(failed).toHaveBeenLastCalledWith("Scarlet is offline");
  expect(failed).toHaveBeenCalledTimes(2);
  expect(speech.busy).toBe(false);
});

it("logs how each transcription went by its size and time, never by its words", async () => {
  const lines: string[] = [];
  startAppLog(written => lines.push(...written));
  try {
    const send = vi.spyOn(api, "speechToText").mockResolvedValue({ text: " trim the intro " });
    await act(() => speech.handle(recording));
    send.mockRejectedValue(new Error("Speech model is still downloading"));
    await act(() => speech.handle(recording));
    flushAppLog();
  } finally { stopAppLog(); }
  expect(lines.some(line => /\[voice\].* transcribed .*bytes=5 chars=14/.test(line))).toBe(true);
  expect(lines.some(line => /\[voice\].* transcribe-failed .*name=Error/.test(line))).toBe(true);
  expect(lines.join("\n")).not.toMatch(/trim the intro|downloading/);
});

it("aborts an in-flight transcription silently on cancel and keeps failed clips for retry", async () => {
  let receivedSignal: AbortSignal | undefined;
  let rejectPending!: (error: unknown) => void;
  const send = vi.spyOn(api, "speechToText").mockImplementation((_blob, opts) => {
    receivedSignal = opts?.signal;
    return new Promise((_resolve, reject) => { rejectPending = reject; });
  });
  let run!: Promise<void>;
  await act(async () => { run = speech.handle(recording); });
  expect(speech.busy).toBe(true);
  expect(receivedSignal?.aborted).toBe(false);
  await act(async () => {
    speech.cancel();
    rejectPending(new DOMException("Cancelled", "AbortError"));
    await run;
  });
  expect(receivedSignal?.aborted).toBe(true);
  expect(speech.busy).toBe(false);
  expect(speech.canRetry).toBe(false);
  expect(failed).not.toHaveBeenCalled();

  // A provider/network failure keeps the clip so retry() re-transcribes without re-recording.
  send.mockRejectedValueOnce(new Error("Couldn't reach OpenAI"));
  await act(() => speech.handle(recording));
  expect(speech.canRetry).toBe(true);
  expect(failed).toHaveBeenCalledWith("Couldn't reach OpenAI");
  send.mockResolvedValueOnce({ text: "Cut the pause" });
  await act(() => speech.retry());
  expect(heard).toHaveBeenCalledExactlyOnceWith("Cut the pause", recording);
  expect(speech.canRetry).toBe(false);

  // Silent no_speech error doesn't offer Retry on an empty recording.
  send.mockRejectedValueOnce(new ScarletApiError(400, "no_speech", "Didn't catch any words."));
  await act(() => speech.handle(recording));
  expect(speech.canRetry).toBe(false);
});

it("keeps a failed local recording on the local final route when retried", async () => {
  const read = vi.spyOn(localApi(), "speechToText").mockRejectedValueOnce(new Error("Busy")).mockResolvedValue({ text: "Keep the intro." });
  await act(async () => speech.handle({ ...recording, localOnly: true, liveText: async () => undefined }));
  expect(speech.canRetry).toBe(true);
  await act(async () => speech.retry());
  expect(read).toHaveBeenCalledTimes(2);
  for (const [, options] of read.mock.calls) expect(options).toMatchObject({ local: "final" });
  expect(heard).toHaveBeenCalledOnce();
});
