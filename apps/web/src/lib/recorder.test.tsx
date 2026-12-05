// @vitest-environment happy-dom
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MicButton } from "../components/agent/MicButton";
import { ProjectLayout } from "../components/shell/ProjectLayout";
import { resetShortcutsStore, useShortcutsStore } from "../stores/shortcuts";
import { useUiStore } from "../stores/ui";
import { flushAppLog, startAppLog, stopAppLog } from "./appLog";
import { encodeWav16k, useRecorder } from "./recorder";

let root: Root | undefined;
let grant: (stream: MediaStream) => void;
const result = vi.fn();
const stopTrack = vi.fn();
const startRecording = vi.fn();
const stream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;

const recorders: TestRecorder[] = [];
class TestRecorder {
  static isTypeSupported() { return true; }
  state = "inactive";
  mimeType = "audio/webm";
  onstop?: () => void;
  onerror?: () => void;
  ondataavailable?: (event: { data: Blob }) => void;
  constructor() { recorders.push(this); }
  start() { this.state = "recording"; startRecording(); }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["voice"]) });
    this.onstop?.();
  }
}

function key(type: "keydown" | "keyup") {
  return act(async () => { window.dispatchEvent(new KeyboardEvent(type, { key: "v" })); });
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("MediaRecorder", TestRecorder);
  vi.clearAllMocks();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: () => new Promise<MediaStream>((resolve) => { grant = resolve; }) },
  });
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(
    <StrictMode><MemoryRouter><ProjectLayout /><MicButton followHold onResult={result} /></MemoryRouter></StrictMode>,
  ));
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["key release", "unmount", "window blur"])("discards late microphone permission after %s", async (action) => {
  await key("keydown");
  expect(useUiStore.getState().voiceHold).toBe(true);
  if (action === "key release") await key("keyup");
  if (action === "window blur") await act(async () => { window.dispatchEvent(new Event("blur")); });
  if (action === "unmount") {
    await act(async () => root!.unmount());
    root = undefined;
  }
  expect(useUiStore.getState().voiceHold).toBe(false);
  await act(async () => { grant(stream); });
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(startRecording).not.toHaveBeenCalled();
  expect(result).not.toHaveBeenCalled();
});

it("delivers one recording on release when permission arrives while held", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  await key("keydown");
  await act(async () => { grant(stream); });
  expect(startRecording).toHaveBeenCalledOnce();
  now.mockReturnValue(2000);
  await key("keyup");
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(result).toHaveBeenCalledOnce();
  expect(result.mock.calls[0]![0]).toMatchObject({ seconds: 1, mimeType: "audio/webm" });
});

it("starts a hold again after the microphone was refused once", async () => {
  const getUserMedia = vi.fn<() => Promise<MediaStream>>()
    .mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"))
    .mockImplementation(() => new Promise<MediaStream>((resolve) => { grant = resolve; }));
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  await key("keydown");
  await key("keyup");
  expect(getUserMedia).toHaveBeenCalledOnce();
  // The editor allows the microphone and holds V again. A click on the mic would ask again, and so does the hold.
  await key("keydown");
  expect(getUserMedia).toHaveBeenCalledTimes(2);
  await act(async () => { grant(stream); });
  expect(startRecording).toHaveBeenCalledOnce();
  now.mockReturnValue(2000);
  await key("keyup");
  expect(result).toHaveBeenCalledOnce();
});

/** The recorder by itself, with what it shows. */
let recorder: ReturnType<typeof useRecorder>;
const heard = vi.fn();
function Recorder() {
  recorder = useRecorder(heard);
  return null;
}
async function recording() {
  const host = createRoot(document.createElement("div"));
  await act(async () => host.render(<Recorder />));
  await act(async () => { void recorder.start(); });
  await act(async () => { grant(stream); });
  expect(recorder.state).toBe("recording");
  return { host, device: recorders.at(-1)! };
}

it("says the recording failed and sends nothing when the recorder breaks part-way", async () => {
  const lines: string[] = [], levels: string[] = [];
  startAppLog((batch, level) => { lines.push(...batch); levels.push(level); });
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const { host, device } = await recording();
  now.mockReturnValue(3000);
  // A recorder that fails reports the error, then hands over what it had and stops.
  await act(async () => { device.onerror!(); device.stop(); });
  expect(recorder).toMatchObject({ state: "error", error: "Recording failed.", recording: false });
  expect(heard).not.toHaveBeenCalled();
  expect(stopTrack).toHaveBeenCalled();
  // The recording's own start goes first, written with the failure; the failure is a warning of its own.
  expect(lines.filter(line => line.startsWith("[error]"))).toEqual([expect.stringMatching(/^\[error\] .* microphone when=recording$/)]);
  expect(levels.at(-1)).toBe("warn");
  stopAppLog();
  expect(lines.at(-1)).toMatch(/^\[voice\] .* stop reason=failed seconds=2 bytes=5$/);
  // The microphone can be tried again.
  await act(async () => { void recorder.start(); });
  await act(async () => { grant(stream); });
  expect(recorder.state).toBe("recording");
  now.mockReturnValue(5000);
  await act(async () => recorder.stop());
  expect(heard).toHaveBeenCalledOnce();
  await act(async () => host.unmount());
});

it("keeps recording past two minutes until stopped, and stops the clock when done", async () => {
  vi.useFakeTimers();
  const lines: string[] = [];
  startAppLog(batch => lines.push(...batch));
  try {
    const { host } = await recording();
    await act(async () => { vi.advanceTimersByTime(30_000); });
    expect(recorder.elapsed).toBeCloseTo(30, 0);
    expect(heard).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(150_000); });
    expect(recorder.state).toBe("recording");
    expect(recorder.elapsed).toBeCloseTo(180, 0);
    expect(heard).not.toHaveBeenCalled();
    await act(async () => recorder.stop());
    expect(heard).toHaveBeenCalledOnce();
    expect(heard.mock.calls[0]![0].seconds).toBeCloseTo(180, 0);
    flushAppLog();
    expect(lines.at(-1)).toMatch(/^\[voice\] .* stop reason=send seconds=180(\.\d+)? bytes=5$/);
    expect(recorder).toMatchObject({ state: "idle", elapsed: 0 });
    // The clock stopped with it.
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(recorder.elapsed).toBe(0);
    await act(async () => host.unmount());
  } finally {
    stopAppLog();
    vi.useRealTimers();
  }
});

it("shows elapsed recording time without a two-minute cap, including past two minutes and an hour", async () => {
  vi.useFakeTimers();
  try {
    let nowMs = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    const el = document.createElement("div");
    const host = createRoot(el);
    await act(async () => host.render(<MemoryRouter><MicButton onResult={result} /></MemoryRouter>));
    const button = () => el.querySelector<HTMLButtonElement>("button")!;
    const timer = () => el.querySelector("[aria-live='polite']")?.textContent?.trim();
    await act(async () => { button().click(); });
    await act(async () => { grant(stream); });
    expect(timer()).toBe("0:00");
    nowMs = 1000 + 125_000;
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(timer()).toBe("2:05");
    expect(timer()).not.toContain("/ 2:00");
    expect(result).not.toHaveBeenCalled();
    nowMs = 1000 + 3_605_000;
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(timer()).toBe("1:00:05");
    await act(async () => { button().click(); });
    expect(result).toHaveBeenCalledOnce();
    expect(result.mock.calls[0]![0].seconds).toBeCloseTo(3_605, 0);
    await act(async () => host.unmount());
  } finally {
    vi.useRealTimers();
  }
});

it("logs each recording's start and why it stopped: sent, too short, thrown away, or a start while one runs", async () => {
  const lines: string[] = [];
  startAppLog(batch => lines.push(...batch.map(line => line.replace(/^(\[\w+\]) \S+ \S+ /, "$1 "))));
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const { host } = await recording();
  await act(async () => { void recorder.start(); });
  now.mockReturnValue(3000);
  await act(async () => recorder.stop());
  await act(async () => { void recorder.start(); });
  await act(async () => { grant(stream); });
  now.mockReturnValue(3200);
  await act(async () => recorder.stop());
  await act(async () => { void recorder.start(); });
  await act(async () => { grant(stream); });
  now.mockReturnValue(9000);
  await act(async () => recorder.stop(true));
  flushAppLog();
  stopAppLog();
  // The microphone's level meter is optional, and this window may have none to read.
  expect(lines.filter(line => line.startsWith("[voice]") && !line.includes("meter-failed"))).toEqual([
    "[voice] start",
    "[voice] start-ignored reason=busy",
    "[voice] stop reason=send seconds=2 bytes=5",
    "[voice] start",
    "[voice] stop reason=too-short seconds=0.2 bytes=5",
    "[voice] start",
    "[voice] stop reason=discard seconds=5.8 bytes=5",
  ]);
  await act(async () => host.unmount());
});

it("throws away a tap too short to be speech, and a recording the editor discards", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const { host } = await recording();
  now.mockReturnValue(1300);
  await act(async () => recorder.stop());
  expect(recorder.state).toBe("idle");
  expect(heard).not.toHaveBeenCalled();
  await act(async () => { void recorder.start(); });
  await act(async () => { grant(stream); });
  now.mockReturnValue(9000);
  await act(async () => recorder.stop(true));
  expect(recorder.state).toBe("idle");
  expect(heard).not.toHaveBeenCalled();
  await act(async () => host.unmount());
});

it.each([
  ["NotAllowedError", "denied", "Microphone access was denied. Allow the microphone for Scarlet and try again."],
  ["SecurityError", "denied", "Microphone access was denied. Allow the microphone for Scarlet and try again."],
  ["NotFoundError", "error", "No microphone found."],
  ["NotReadableError", "error", "The microphone is in use"],
] as const)("says why the microphone couldn't be used (%s), and logs the kind of refusal", async (name, state, message) => {
  const lines: string[] = [], levels: string[] = [];
  startAppLog((batch, level) => { lines.push(...batch); levels.push(level); });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => Promise.reject(new DOMException("The microphone is in use", name)) } });
  const host = createRoot(document.createElement("div"));
  await act(async () => host.render(<Recorder />));
  await act(async () => { await recorder.start(); });
  stopAppLog();
  expect(recorder).toMatchObject({ state, error: message, recording: false });
  expect(lines).toEqual([expect.stringMatching(new RegExp(`^\\[error\\] .* microphone when=starting name=${name}$`))]);
  expect(levels).toEqual(["warn"]);
  expect(startRecording).not.toHaveBeenCalled();
  await act(async () => host.unmount());
});

it("is unsupported where the window can't record, and does nothing when asked to", async () => {
  vi.stubGlobal("MediaRecorder", undefined);
  const asked = vi.fn();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: asked } });
  const host = createRoot(document.createElement("div"));
  await act(async () => host.render(<Recorder />));
  expect(recorder.state).toBe("unsupported");
  await act(async () => { await recorder.start(); });
  expect(asked).not.toHaveBeenCalled();
  expect(recorder.state).toBe("unsupported");
  await act(async () => host.unmount());
});

it("reads the voice's level from the microphone, from silence to clear speech", async () => {
  const { voiceLevel } = await import("./recorder");
  expect(voiceLevel([])).toBe(0);
  expect(voiceLevel(new Float32Array(512))).toBe(0);
  // About -60 dB is silence, -26 dB ordinary speech, and -14 dB loud speech.
  expect(voiceLevel(new Float32Array(512).fill(0.001))).toBe(0);
  expect(voiceLevel(new Float32Array(512).fill(0.05))).toBeCloseTo(0.72, 1);
  expect(voiceLevel(new Float32Array(512).fill(0.2))).toBe(1);
});

it("rings the mic with the voice while it records, and lets it go when it stops", async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const close = vi.fn(async () => {});
  let loud = 0.2;
  class TestAudio {
    resume = async () => {};
    close = close;
    createAnalyser() { return { fftSize: 0, getFloatTimeDomainData: (out: Float32Array) => out.fill(loud) }; }
    createMediaStreamSource() { return { connect() {} }; }
  }
  vi.stubGlobal("AudioContext", TestAudio);
  const button = () => document.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => root!.unmount());
  root = createRoot(host);
  await act(async () => root!.render(<MemoryRouter><MicButton onResult={result} /></MemoryRouter>));
  await act(async () => { button().click(); });
  await act(async () => { grant(stream); });
  expect(button().className).toContain("mic-voice");
  const draw = async () => act(async () => { frames.splice(0).forEach(cb => cb(0)); });
  await draw();
  expect(button().style.getPropertyValue("--voice")).toBe("1.000");
  // Between words it falls back gently, not at once.
  loud = 0;
  await draw();
  expect(button().style.getPropertyValue("--voice")).toBe("0.860");
  await act(async () => { button().click(); });
  expect(button().style.getPropertyValue("--voice")).toBe("");
  expect(button().className).not.toContain("mic-voice");
  expect(close).toHaveBeenCalled();
  host.remove();
});

it("holds the mic's ring still while it records with motion reduced, and follows the voice again when motion is let back", async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  let reduced = true;
  const query = window.matchMedia("(prefers-reduced-motion: reduce)");
  vi.spyOn(window, "matchMedia").mockReturnValue(Object.create(query, { matches: { get: () => reduced } }));
  class TestAudio {
    resume = async () => {};
    close = async () => {};
    createAnalyser() { return { fftSize: 0, getFloatTimeDomainData: (out: Float32Array) => out.fill(0.2) }; }
    createMediaStreamSource() { return { connect() {} }; }
  }
  vi.stubGlobal("AudioContext", TestAudio);
  const button = () => document.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => root!.unmount());
  root = createRoot(host);
  await act(async () => root!.render(<MemoryRouter><MicButton onResult={result} /></MemoryRouter>));
  await act(async () => { button().click(); });
  await act(async () => { grant(stream); });
  const draw = async () => act(async () => { frames.splice(0).forEach(cb => cb(0)); });
  // The ring rests at its width, so it still says it records, and doesn't move with the voice.
  await draw();
  expect(button().className).toContain("mic-voice");
  expect(button().style.getPropertyValue("--voice")).toBe("");
  // The setting is read as it records: let back, the ring follows the voice on the next frame; reduced again, it rests.
  reduced = false;
  await draw();
  expect(button().style.getPropertyValue("--voice")).toBe("1.000");
  reduced = true;
  await draw();
  expect(button().style.getPropertyValue("--voice")).toBe("");
  await act(async () => { button().click(); });
  host.remove();
});

it("names the V key only on the mic that follows it", async () => {
  const el = document.createElement("div");
  const host = createRoot(el);
  await act(async () => host.render(<><MicButton followHold onResult={result} label="Talk to Scarlet" /><MicButton onResult={result} /></>));
  expect([...el.querySelectorAll("button")].map(b => b.title)).toEqual(["Talk to Scarlet (hold V)", "Record a voice note"]);
  await act(async () => host.unmount());
});

it("names the red button for what a press does, and throws the recording away on Esc, which does nothing else", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const el = document.createElement("div");
  document.body.append(el);
  const host = createRoot(el);
  await act(async () => host.render(<MicButton onResult={result} label="Talk to Scarlet" />));
  const button = () => el.querySelector<HTMLButtonElement>("button")!;
  // What the page listens for Esc with, one put up before anything else hears a key and one after: a card that closes,
  // a tag or a marked range that clears, a queued request's words put back.
  const early = vi.fn(), late = vi.fn();
  window.addEventListener("keydown", early, true);
  document.addEventListener("keydown", late);
  const esc = async () => {
    const pressed = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => { button().dispatchEvent(pressed); });
    return pressed;
  };
  await act(async () => { button().click(); });
  await act(async () => { grant(stream); });
  expect([button().title, button().getAttribute("aria-label"), button().getAttribute("aria-pressed")]).toEqual(["Send (Esc to discard)", "Send (Esc to discard)", "true"]);
  // Esc: the recording stops and nothing of it is handed over. The press goes no further.
  now.mockReturnValue(3000);
  const pressed = await esc();
  expect(result).not.toHaveBeenCalled();
  expect(stopTrack).toHaveBeenCalled();
  expect([button().title, button().getAttribute("aria-pressed")]).toEqual(["Talk to Scarlet", "false"]);
  expect([pressed.defaultPrevented, early.mock.calls.length, late.mock.calls.length]).toEqual([true, 0, 0]);
  // With nothing recording, Esc is the page's as ever.
  expect((await esc()).defaultPrevented).toBe(false);
  expect([early.mock.calls.length, late.mock.calls.length]).toEqual([1, 1]);
  // A press on the red button still sends what was said.
  await act(async () => { button().click(); });
  await act(async () => { grant(stream); });
  now.mockReturnValue(5000);
  await act(async () => { button().click(); });
  expect(result).toHaveBeenCalledOnce();
  expect(result.mock.calls[0]![0]).toMatchObject({ seconds: 2 });
  window.removeEventListener("keydown", early, true);
  document.removeEventListener("keydown", late);
  await act(async () => host.unmount());
  el.remove();
});

it("sends nothing when V is let go after Esc threw the held recording away, and records the next hold as ever", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  await key("keydown");
  await act(async () => { grant(stream); });
  expect(startRecording).toHaveBeenCalledOnce();
  now.mockReturnValue(3000);
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(stopTrack).toHaveBeenCalledOnce();
  await key("keyup");
  expect(result).not.toHaveBeenCalled();
  await key("keydown");
  await act(async () => { grant(stream); });
  now.mockReturnValue(5000);
  await key("keyup");
  expect(result).toHaveBeenCalledOnce();
});

it("shows a visible Discard button during active dictation that discards the recording without sending", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const el = document.createElement("div");
  document.body.append(el);
  const host = createRoot(el);
  await act(async () => host.render(<MicButton onResult={result} label="Talk to Scarlet" />));
  const mic = () => el.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  const cancelBtn = () => el.querySelector<HTMLButtonElement>('button[aria-label="Discard recording"]');

  expect(cancelBtn()).toBeNull();
  await act(async () => { mic().click(); });
  await act(async () => { grant(stream); });
  expect(cancelBtn()?.textContent).toBe("Discard");
  expect(cancelBtn()?.title).toBe("Discard recording (Esc)");

  now.mockReturnValue(3500);
  await act(async () => { cancelBtn()!.click(); });
  expect(result).not.toHaveBeenCalled();
  expect(stopTrack).toHaveBeenCalled();
  expect(mic().getAttribute("aria-pressed")).toBe("false");
  expect(cancelBtn()).toBeNull();

  await act(async () => host.unmount());
  el.remove();
});

it("names the red button for review when what was said waits in the box, and still hands over the recording on a press", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const el = document.createElement("div");
  document.body.append(el);
  const host = createRoot(el);
  await act(async () => host.render(<MicButton review onResult={result} label="Talk to Scarlet" />));
  const button = () => el.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  await act(async () => { button().click(); });
  await act(async () => { grant(stream); });
  expect([button().title, button().getAttribute("aria-label")]).toEqual(["Stop and review (Esc to discard)", "Stop and review (Esc to discard)"]);
  now.mockReturnValue(3000);
  await act(async () => { button().click(); });
  expect(result).toHaveBeenCalledOnce();
  expect(button().title).toBe("Talk to Scarlet");
  await act(async () => host.unmount());
  el.remove();
});

it("encodes mono PCM chunks directly into a 16 kHz mono 16-bit RIFF WAV", async () => {
  // 0.1 s at 48 kHz = 4800 samples -> 1600 samples at 16 kHz -> 44 + 3200 bytes.
  const samples = new Float32Array(4800).fill(0.5);
  const blob = encodeWav16k([samples.subarray(0, 2400), samples.subarray(2400)], 48_000);
  expect(blob.type).toBe("audio/wav");
  expect(blob.size).toBe(44 + 1600 * 2);
  const view = new DataView(await blob.arrayBuffer());
  const ascii = (start: number, len: number) => String.fromCharCode(...new Uint8Array(view.buffer, start, len));
  expect(ascii(0, 4)).toBe("RIFF");
  expect(ascii(8, 8)).toBe("WAVEfmt ");
  expect(view.getUint16(20, true)).toBe(1); // PCM
  expect(view.getUint16(22, true)).toBe(1); // mono
  expect(view.getUint32(24, true)).toBe(16_000);
  expect(view.getUint16(34, true)).toBe(16);
  expect(ascii(36, 4)).toBe("data");
  expect(view.getUint32(40, true)).toBe(3200);
  expect(view.getInt16(44, true)).toBeCloseTo(16384, -1);
});

it("shows the configured Hold-to-talk shortcut in the tooltip and omits it when unbound", async () => {
  const el = document.createElement("div");
  const host = createRoot(el);
  try {
    useShortcutsStore.getState().setBinding("voiceHold", "B");
    await act(async () => host.render(<MicButton followHold onResult={result} label="Talk to Scarlet" />));
    expect(el.querySelector("button")!.title).toBe("Talk to Scarlet (hold B)");
    await act(async () => useShortcutsStore.getState().setBinding("voiceHold", null));
    expect(el.querySelector("button")!.title).toBe("Talk to Scarlet");
  } finally {
    await act(async () => host.unmount());
    resetShortcutsStore();
  }
});

it("shows Starting microphone… and Transcribing… bars with Cancel actions and Esc support", async () => {
  const el = document.createElement("div");
  document.body.append(el);
  const host = createRoot(el);
  const cancelTranscribe = vi.fn();
  const lateEsc = vi.fn();
  document.addEventListener("keydown", lateEsc);
  try {
    await act(async () => host.render(<MicButton onResult={result} label="Talk to Scarlet" />));
    await act(async () => el.querySelector<HTMLButtonElement>("button")!.click());
    expect(el.textContent).toContain("Starting microphone…");
    expect(el.querySelector('button[aria-label="Cancel microphone request"]')).not.toBeNull();
    // Esc cancels the pending microphone open without propagating to the page.
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(el.textContent).not.toContain("Starting microphone…");
    expect(lateEsc).not.toHaveBeenCalled();

    // Transcribing bar shows clear status and cancels on button click or Esc.
    await act(async () => host.render(<MicButton onResult={result} transcribing onCancelTranscribe={cancelTranscribe} label="Talk to Scarlet" />));
    expect(el.textContent).toContain("Transcribing…");
    const cancelBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Cancel transcription"]')!;
    expect(cancelBtn).not.toBeNull();
    await act(async () => cancelBtn.click());
    expect(cancelTranscribe).toHaveBeenCalledTimes(1);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(cancelTranscribe).toHaveBeenCalledTimes(2);
    expect(lateEsc).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener("keydown", lateEsc);
    await act(async () => host.unmount());
    el.remove();
  }
});
