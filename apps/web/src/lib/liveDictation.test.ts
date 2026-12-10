// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_SIGN_IN_REQUIRED, LIVE_DICTATION_SETTINGS_CHANGED, type LiveDictationEvent } from "@scarlet/shared";
import { openLiveDictation } from "./liveDictation";

let socket: TestSocket;
class TestSocket {
  static OPEN = 1;
  static CLOSING = 2;
  readyState = TestSocket.OPEN;
  bufferedAmount = 0;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(readonly url: string) { socket = this; }
  send = vi.fn<(data: string | ArrayBuffer) => void>();
  close = vi.fn(() => { this.readyState = TestSocket.CLOSING; });
  receive(data: LiveDictationEvent) { this.onmessage?.({ data: JSON.stringify(data) }); }
}

beforeEach(() => vi.stubGlobal("WebSocket", TestSocket));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const frame = new Float32Array(4096).fill(0.25);

it("queues microphone audio until the session is ready and returns the final words on stop", async () => {
  const preview = vi.fn();
  const stream = openLiveDictation("ws://127.0.0.1", 16_000, preview)!;
  stream.write(frame);
  expect(socket.send).not.toHaveBeenCalled();
  socket.receive({ type: "ready" });
  expect(socket.send).toHaveBeenCalledWith(expect.any(ArrayBuffer));
  socket.receive({ type: "preview", text: "Keep the" });
  expect(preview).toHaveBeenLastCalledWith({ type: "preview", text: "Keep the" });
  const result = stream.finish(new AbortController().signal);
  expect(socket.send).toHaveBeenLastCalledWith("finish");
  socket.receive({ type: "done", text: "Keep the last word." });
  socket.onclose?.();
  expect(await result).toBe("Keep the last word.");
  expect(preview.mock.calls).toEqual([[{ type: "preview", text: "Keep the" }], [null]]);
  expect(socket.close).toHaveBeenCalledOnce();
});

it("clears the preview and ignores late words when dictation is cancelled", async () => {
  const preview = vi.fn();
  const stream = openLiveDictation("ws://127.0.0.1", 16_000, preview)!;
  socket.receive({ type: "ready" });
  stream.write(frame);
  const controller = new AbortController();
  const result = stream.finish(controller.signal);
  controller.abort();
  socket.receive({ type: "done", text: "Discarded words." });
  expect(await result).toBeUndefined();
  socket.onerror?.();
  expect(preview).toHaveBeenCalledExactlyOnceWith(null);
  expect(socket.close).toHaveBeenCalledOnce();
});

it("reports a dropped connection once and lets the original audio be transcribed", async () => {
  const preview = vi.fn();
  const stream = openLiveDictation("ws://127.0.0.1", 16_000, preview)!;
  socket.receive({ type: "ready" });
  stream.write(frame);
  socket.receive({ type: "preview", text: "Keep the" });
  socket.onerror?.();
  socket.onclose?.();
  socket.receive({ type: "preview", text: "Late partial" });
  stream.write(frame);
  expect(await stream.finish(new AbortController().signal)).toBeUndefined();
  expect(preview.mock.calls).toEqual([[{ type: "preview", text: "Keep the" }], [{ type: "interrupted" }]]);
  expect(socket.send).toHaveBeenCalledOnce();
  expect(socket.close).toHaveBeenCalledOnce();
});

it("forwards a rejected account after stop instead of falling back as if the connection dropped", async () => {
  const preview = vi.fn();
  const stream = openLiveDictation("ws://127.0.0.1", 16_000, preview)!;
  stream.write(frame);
  socket.receive({ type: "sign-in-required" });
  socket.onclose?.();
  expect(socket.send).not.toHaveBeenCalled();
  await expect(stream.finish(new AbortController().signal)).rejects.toMatchObject({ code: ELEVENLABS_SIGN_IN_REQUIRED });
  expect(preview).toHaveBeenCalledExactlyOnceWith({ type: "interrupted" });
});

it("preserves the original connection for fallback and treats a workspace change as a retryable failure", async () => {
  const stream = openLiveDictation("ws://127.0.0.1", 16_000, vi.fn(), "2/billing-session")!;
  expect(new URL(socket.url).searchParams.get("elevenLabsConnection")).toBe("2/billing-session");
  expect(stream.connection?.()).toBe("2/billing-session");
  socket.receive({ type: "connection", revision: "2/billing-session" });
  socket.receive({ type: "ready" });
  stream.write(frame);
  socket.receive({ type: "connection-changed" });
  stream.write(frame);
  expect(stream.connection?.()).toBe("2/billing-session");
  expect(socket.send).toHaveBeenCalledTimes(1);
  await expect(stream.finish(new AbortController().signal)).rejects.toMatchObject({ code: ELEVENLABS_CONNECTION_CHANGED });
});

it("closes live dictation and rejects recorded fallback when its settings change", async () => {
  const preview = vi.fn();
  const stream = openLiveDictation("ws://127.0.0.1", 16_000, preview)!;
  socket.receive({ type: "ready" });
  stream.write(frame);
  socket.receive({ type: "preview", text: "Partial words" });
  socket.receive({ type: "settings-changed" });
  socket.onclose?.();
  stream.write(frame);
  await expect(stream.finish(new AbortController().signal)).rejects.toMatchObject({ code: LIVE_DICTATION_SETTINGS_CHANGED });
  expect(preview.mock.calls).toEqual([[{ type: "preview", text: "Partial words" }], [null]]);
  expect(socket.send).toHaveBeenCalledOnce();
});

it("reports a connection that never becomes ready while recording", async () => {
  vi.useFakeTimers();
  const preview = vi.fn();
  const stream = openLiveDictation("ws://127.0.0.1", 16_000, preview)!;
  stream.write(frame);
  await vi.advanceTimersByTimeAsync(6000);
  expect(preview).toHaveBeenCalledExactlyOnceWith({ type: "interrupted" });
  socket.receive({ type: "ready" });
  expect(socket.send).not.toHaveBeenCalled();
  expect(await stream.finish(new AbortController().signal)).toBeUndefined();
});

it.each(["timeout", "disconnect"])("falls back silently on %s while finishing", async failure => {
  vi.useFakeTimers();
  const preview = vi.fn();
  const stream = openLiveDictation("ws://127.0.0.1", 16_000, preview)!;
  socket.receive({ type: "ready" });
  stream.write(frame);
  const result = stream.finish(new AbortController().signal);
  if (failure === "timeout") await vi.advanceTimersByTimeAsync(5000);
  else socket.onclose?.();
  socket.receive({ type: "done", text: "Late words." });
  expect(await result).toBeUndefined();
  expect(preview).toHaveBeenCalledExactlyOnceWith(null);
});
