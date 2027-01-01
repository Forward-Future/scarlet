// @vitest-environment happy-dom
import { StrictMode, act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MicButton } from "../components/agent/MicButton";
import { ProjectLayout } from "../components/shell/ProjectLayout";
import { SettingsPrompt } from "../pages/SettingsPrompt";
import { useMessageDraft } from "./localChoice";
import { resetShortcutsStore, useShortcutsStore } from "../stores/shortcuts";
import { useUiStore } from "../stores/ui";
import { flushAppLog, startAppLog, stopAppLog } from "./appLog";
import { api } from "./client";
import { PageCovered } from "./pageVisibility";
import { encodeWav16k, releaseWarmMic, setMicWarmMs, useRecorder, type StartRecorderStream } from "./recorder";
import { useSpeech } from "./speech";

let root: Root | undefined;
let container: HTMLDivElement;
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
  // Each recording opens the microphone afresh here; the tests of a warm microphone turn it on themselves.
  setMicWarmMs(0);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("MediaRecorder", TestRecorder);
  vi.clearAllMocks();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: () => new Promise<MediaStream>((resolve) => { grant = resolve; }) },
  });
  container = document.createElement("div");
  root = createRoot(container);
  await showMic(false);
});

const showMic = (covered: boolean, cancel?: () => void, disabled = false) => act(async () => root!.render(
  <StrictMode><MemoryRouter><PageCovered.Provider value={covered}>
    <ProjectLayout /><MicButton followHold onResult={result} transcribing={!!cancel} onCancelTranscribe={cancel} disabled={disabled} />
  </PageCovered.Provider></MemoryRouter></StrictMode>,
));

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  releaseWarmMic();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["key release", "unmount", "window blur", "opening Settings"])("discards late microphone permission after %s", async (action) => {
  await key("keydown");
  expect(useUiStore.getState().voiceHold).toBe(true);
  if (action === "key release") await key("keyup");
  if (action === "opening Settings") await showMic(true);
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

it.each(["click", "hold"])("stops a %s recording for review on entering Settings and leaves Esc to Settings", async mode => {
  setMicWarmMs(60_000);
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  if (mode === "hold") await key("keydown");
  else await act(async () => container.querySelector<HTMLButtonElement>(".mic-ready")!.click());
  await act(async () => grant(stream));
  expect(startRecording).toHaveBeenCalledOnce();
  now.mockReturnValue(2000);
  // MediaRecorder delivers its final audio asynchronously, after Settings has opened.
  const device = recorders.at(-1)!;
  vi.spyOn(device, "stop").mockImplementationOnce(() => { device.state = "inactive"; });
  await showMic(true);
  expect(device.stop).toHaveBeenCalledOnce();
  expect(useUiStore.getState().voiceHold).toBe(false);
  expect(result).not.toHaveBeenCalled();
  await act(async () => device.stop());
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(result).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ seconds: 1 }));
  const cancel = vi.fn();
  await showMic(true, cancel);
  const escape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
  await act(async () => { window.dispatchEvent(escape); });
  expect(escape.defaultPrevented).toBe(false);
  expect(cancel).not.toHaveBeenCalled();
  await showMic(false);
  expect(startRecording).toHaveBeenCalledOnce();
  expect(result).toHaveBeenCalledOnce();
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

it("keeps recording a hold when the button goes off, delivers it on release and starts no other", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  await key("keydown");
  await act(async () => { grant(stream); });
  now.mockReturnValue(2000);
  await showMic(false, undefined, true);
  expect(stopTrack).not.toHaveBeenCalled();
  now.mockReturnValue(3000);
  await key("keyup");
  expect(result).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ seconds: 2 }));
  expect(stopTrack).toHaveBeenCalledOnce();
  await key("keydown");
  expect(container.querySelector<HTMLButtonElement>(".mic-ready")!.disabled).toBe(true);
  await key("keyup");
  expect(startRecording).toHaveBeenCalledOnce();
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
    "[voice] start warm=false",
    "[voice] start-ignored reason=busy",
    "[voice] stop reason=send seconds=2 bytes=5",
    "[voice] start warm=false",
    "[voice] stop reason=too-short seconds=0.2 bytes=5",
    "[voice] start warm=false",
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

async function startMicRing(initialLevel = 0.2) {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const audio = audioThatHears(initialLevel);
  const button = () => document.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => root!.unmount());
  root = createRoot(host);
  await act(async () => root!.render(<MemoryRouter><MicButton onResult={result} /></MemoryRouter>));
  await act(async () => { button().click(); });
  await act(async () => { grant(stream); });
  const draw = () => act(async () => { frames.splice(0).forEach(cb => cb(0)); });
  return { audio, button, draw, cleanup: () => host.remove() };
}

it("rings the mic with the voice while it records, and lets it go when it stops", async () => {
  const { audio, button, draw, cleanup } = await startMicRing(0.2);
  expect(button().className).toContain("mic-voice");
  await draw();
  expect(button().style.getPropertyValue("--voice")).toBe("1.000");
  // Between words it falls back gently, not at once.
  audio.state.level = 0;
  await draw();
  expect(button().style.getPropertyValue("--voice")).toBe("0.860");
  await act(async () => { button().click(); });
  expect(button().style.getPropertyValue("--voice")).toBe("");
  expect(button().className).not.toContain("mic-voice");
  expect(audio.close).toHaveBeenCalled();
  cleanup();
});

it("holds the mic's ring still while it records with motion reduced, and follows the voice again when motion is let back", async () => {
  let reduced = true;
  const query = window.matchMedia("(prefers-reduced-motion: reduce)");
  vi.spyOn(window, "matchMedia").mockReturnValue(Object.create(query, { matches: { get: () => reduced } }));
  const { button, draw, cleanup } = await startMicRing(0.2);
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
  cleanup();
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
  expect([button().title, button().getAttribute("aria-label"), button().getAttribute("aria-pressed")]).toEqual(["Stop and review (Esc to discard)", "Stop and review (Esc to discard)", "true"]);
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
  // A press on the red button hands the recording to the composer for review.
  await act(async () => { button().click(); });
  await act(async () => { grant(stream); });
  now.mockReturnValue(5000);
  await act(async () => { button().click(); });
  expect(result).toHaveBeenCalledOnce();
  expect(result.mock.calls[0]![0]).toMatchObject({ seconds: 2 });
  expect(button().title).toBe("Talk to Scarlet");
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

/** A microphone whose level meter and PCM tap the test drives: `level` is what it hears, `feed` sends PCM to the tap. */
function audioThatHears(initial = 0) {
  const state = { level: initial, processors: [] as { onaudioprocess: ((e: { inputBuffer: { getChannelData(): Float32Array } }) => void) | null }[] };
  const close = vi.fn(async () => {});
  class TestAudio {
    sampleRate = 16_000;
    destination = {};
    resume = async () => {};
    close = close;
    createAnalyser() { return { fftSize: 0, getFloatTimeDomainData: (out: Float32Array) => out.fill(state.level) }; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() { const p = { onaudioprocess: null, connect() {}, disconnect() {} }; state.processors.push(p); return p; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
  }
  vi.stubGlobal("AudioContext", TestAudio);
  const feed = (samples: Float32Array) => state.processors.at(-1)!.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } });
  return { state, close, feed };
}

it.each(["blur", "pagehide", "visibilitychange"])("cancels a click to start live dictation if %s precedes microphone access", async event => {
  audioThatHears(0.2);
  const startStream = vi.fn<StartRecorderStream>();
  const el = document.createElement("div");
  await act(async () => root!.unmount());
  root = createRoot(el);
  await act(async () => root!.render(<MicButton startStream={startStream} onResult={result} />));
  await act(async () => el.querySelector<HTMLButtonElement>("button[aria-pressed]")!.click());
  expect(el.textContent).toContain("Starting microphone");
  await act(async () => {
    if (event === "visibilitychange") {
      vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      document.dispatchEvent(new Event(event));
    } else window.dispatchEvent(new Event(event));
  });
  await act(async () => grant(stream));
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(startRecording).not.toHaveBeenCalled();
  expect(startStream).not.toHaveBeenCalled();
  expect(result).not.toHaveBeenCalled();
  expect(el.querySelector("button[aria-pressed=false]")).not.toBeNull();
});

it.each(["blur", "pagehide", "visibilitychange"])("stops live dictation at once on %s and keeps the words said by then for review", async event => {
  const audio = audioThatHears(0.2);
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const transcribe = vi.spyOn(api, "speechToText");
  const onText = vi.fn();
  const write = vi.fn(), cancel = vi.fn(), finish = vi.fn().mockResolvedValue("Cut the part where I repeat myself.");
  function LiveMic() {
    const speech = useSpeech(onText, vi.fn());
    return <MicButton startStream={() => ({ write, finish, cancel })} onResult={speech.handle} transcribing={speech.busy} onCancelTranscribe={speech.cancel} />;
  }
  const el = document.createElement("div");
  await act(async () => root!.unmount());
  root = createRoot(el);
  await act(async () => root!.render(<LiveMic />));
  await act(async () => el.querySelector<HTMLButtonElement>("button[aria-pressed]")!.click());
  await act(async () => grant(stream));
  audio.feed(new Float32Array(8000).fill(0.25));
  now.mockReturnValue(5000);
  // MediaRecorder delivers its final audio after the window has gone. Leaving is often several events in a row.
  const device = recorders.at(-1)!;
  const stopped = vi.spyOn(device, "stop").mockImplementationOnce(() => { device.state = "inactive"; });
  const leave = () => act(async () => {
    if (event === "visibilitychange") {
      vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      document.dispatchEvent(new Event(event));
    } else window.dispatchEvent(new Event(event));
  });
  await leave();
  await leave();
  expect(stopped).toHaveBeenCalledOnce();
  // Nothing said from here on is heard.
  audio.feed(new Float32Array(8000).fill(0.5));
  expect(write).toHaveBeenCalledOnce();
  await act(async () => device.stop());
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(onText).toHaveBeenCalledExactlyOnceWith("Cut the part where I repeat myself.", expect.objectContaining({ seconds: 4 }));
  expect(cancel).not.toHaveBeenCalled();
  expect(transcribe).not.toHaveBeenCalled();
  await leave();
  expect(onText).toHaveBeenCalledOnce();
  expect(el.querySelector("button[aria-pressed=false]")).not.toBeNull();
});

// Letting go of the key finishes the recording, and leaving the window lets go of it. Only Esc throws one away.
it.each(["blur", "visibilitychange"])("keeps what was said while the talk key was held on %s", async event => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  await key("keydown");
  await act(async () => { grant(stream); });
  now.mockReturnValue(3000);
  await act(async () => {
    if (event === "visibilitychange") {
      vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      document.dispatchEvent(new Event(event));
    } else window.dispatchEvent(new Event(event));
  });
  expect(useUiStore.getState().voiceHold).toBe(false);
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(result).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ seconds: 2 }));
});

it("keeps live dictation held with the talk key when the window loses focus", async () => {
  audioThatHears(0.2);
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const finish = vi.fn().mockResolvedValue("Half a sentence"), cancel = vi.fn();
  await act(async () => root!.render(<StrictMode><MemoryRouter>
    <ProjectLayout /><MicButton followHold startStream={() => ({ write: vi.fn(), finish, cancel })} onResult={result} />
  </MemoryRouter></StrictMode>));
  await key("keydown");
  await act(async () => grant(stream));
  now.mockReturnValue(5000);
  const device = recorders.at(-1)!;
  vi.spyOn(device, "stop").mockImplementationOnce(() => { device.state = "inactive"; });
  await act(async () => { window.dispatchEvent(new Event("blur")); });
  await act(async () => device.stop());
  expect(useUiStore.getState().voiceHold).toBe(false);
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(cancel).not.toHaveBeenCalled();
  expect(result).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ seconds: 4 }));
});

it.each(["stop", "Escape", "Escape before stop completes"])("handles a live preview interruption followed by %s", async action => {
  const audio = audioThatHears(0.2);
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const transcribe = vi.spyOn(api, "speechToText").mockResolvedValue({ text: "Complete draft." });
  const onText = vi.fn();
  const onError = vi.fn();
  const finish = vi.fn().mockResolvedValue(undefined);
  const cancel = vi.fn();
  const startStream = vi.fn<StartRecorderStream>().mockReturnValue({ write: vi.fn(), finish, cancel });
  function LiveMic() {
    const speech = useSpeech(onText, onError);
    return <MicButton startStream={startStream} onResult={speech.handle} transcribing={speech.busy} onCancelTranscribe={speech.cancel} />;
  }

  const el = document.createElement("div");
  await act(async () => root!.unmount());
  root = createRoot(el);
  await act(async () => root!.render(<LiveMic />));
  const button = () => el.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  const start = async () => {
    await act(async () => button().click());
    await act(async () => grant(stream));
  };
  const escape = () => act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });

  await start();
  const device = recorders.at(-1)!;
  const lateError = device.onerror;
  const lateStop = device.onstop;
  const update = startStream.mock.calls[0]![1];
  audio.feed(new Float32Array(8000).fill(0.25));
  await act(async () => update({ type: "preview", text: "Partial words" }));
  expect(el.textContent).toContain("Partial words");
  expect(el.textContent).not.toContain("Live preview interrupted");
  await act(async () => update({ type: "interrupted" }));
  expect(el.querySelector('[role="status"]')?.textContent).toBe("Live preview interrupted. Keep speaking.");
  expect(el.textContent).not.toContain("Partial words");
  expect(button().getAttribute("aria-pressed")).toBe("true");
  expect(transcribe).not.toHaveBeenCalled();

  audio.feed(new Float32Array(8000).fill(0.5));
  now.mockReturnValue(2000);
  if (action === "stop") {
    await act(async () => button().click());
    expect(finish).toHaveBeenCalledOnce();
    expect(transcribe).toHaveBeenCalledOnce();
    const blob = transcribe.mock.calls[0]![0];
    expect(blob.size).toBe(44 + 16_000 * 2);
    const wav = new DataView(await blob.arrayBuffer());
    expect(wav.getInt16(44, true)).toBe(8192);
    expect(wav.getInt16(44 + 8000 * 2, true)).toBe(16384);
    expect(onText).toHaveBeenCalledExactlyOnceWith("Complete draft.", expect.objectContaining({ blob }));
  } else {
    if (action === "Escape before stop completes") {
      vi.spyOn(device, "stop").mockImplementationOnce(() => { device.state = "inactive"; });
      await act(async () => button().click());
      expect(el.textContent).not.toContain("Live preview interrupted");
    }
    await escape();
    if (action === "Escape before stop completes") await act(async () => device.stop());
    expect(cancel).toHaveBeenCalledOnce();
    expect(finish).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    expect(onText).not.toHaveBeenCalled();
  }
  expect(onError).not.toHaveBeenCalled();
  expect(el.textContent).not.toContain("Live preview interrupted");

  await start();
  await act(async () => {
    startStream.mock.calls[1]![1]({ type: "preview", text: "Fresh words" });
    update({ type: "interrupted" });
    lateError?.();
    lateStop?.();
  });
  expect(button().getAttribute("aria-pressed")).toBe("true");
  expect(el.textContent).toContain("Fresh words");
  expect(el.textContent).not.toContain("Live preview interrupted");
  await escape();
  expect(transcribe).toHaveBeenCalledTimes(action === "stop" ? 1 : 0);
});

it("keeps the microphone open a minute after a recording, so the next starts at once with the half second before its press", async () => {
  vi.useFakeTimers();
  setMicWarmMs(60_000);
  const getUserMedia = vi.fn(() => new Promise<MediaStream>((resolve) => { grant = resolve; }));
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  const audio = audioThatHears(0.2);
  const lines: string[] = [];
  startAppLog(batch => lines.push(...batch.map(line => line.replace(/^(\[\w+\]) \S+ \S+ /, "$1 "))));
  let nowMs = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => nowMs);
  try {
    const { host } = await recording();
    expect(getUserMedia).toHaveBeenCalledOnce();
    nowMs = 3000;
    await act(async () => recorder.stop());
    expect(heard).toHaveBeenCalledOnce();
    // Still open: nothing stopped, nothing closed.
    expect(stopTrack).not.toHaveBeenCalled();
    expect(audio.close).not.toHaveBeenCalled();
    // While it waits, the last half second is kept, and the next recording starts with it, without asking again.
    audio.feed(new Float32Array(16_000).fill(0.1));
    audio.feed(new Float32Array(4_000).fill(0.3));
    await act(async () => { void recorder.start(); });
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(recorder.state).toBe("recording");
    audio.feed(new Float32Array(16_000).fill(0.5));
    nowMs = 5000;
    await act(async () => recorder.stop());
    const wav = heard.mock.calls[1]![0].blob as Blob;
    // 0.5 s kept from before the press (the last 0.25 s of 0.1 and the 0.25 s of 0.3) and the second said after it.
    expect(wav.size).toBe(44 + (8_000 + 16_000) * 2);
    flushAppLog();
    expect(lines.filter(line => line.startsWith("[voice] start"))).toEqual(["[voice] start warm=false", "[voice] start warm=true"]);
    // A minute later it closes by itself.
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(audio.close).toHaveBeenCalledOnce();
    await act(async () => host.unmount());
  } finally {
    stopAppLog();
    vi.useRealTimers();
  }
});

it.each(["window blur", "hidden window"])("lets go of a warm microphone at once on a %s", async (how) => {
  setMicWarmMs(60_000);
  audioThatHears(0.2);
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const { host } = await recording();
  now.mockReturnValue(3000);
  await act(async () => recorder.stop());
  expect(stopTrack).not.toHaveBeenCalled();
  if (how === "window blur") window.dispatchEvent(new Event("blur"));
  else {
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
  }
  expect(stopTrack).toHaveBeenCalledOnce();
  await act(async () => host.unmount());
});

it("says the microphone is starting until its first real sound, and shows listening after a moment anyway", async () => {
  vi.useFakeTimers();
  const audio = audioThatHears(0);
  try {
    const host = createRoot(document.createElement("div"));
    await act(async () => host.render(<Recorder />));
    await act(async () => { void recorder.start(); });
    await act(async () => { grant(stream); });
    // Open, recording, but only zeros so far (a Bluetooth microphone switching over): not yet listening.
    expect(startRecording).toHaveBeenCalledOnce();
    expect(recorder.state).toBe("requesting");
    audio.state.level = 0.05;
    await act(async () => { vi.advanceTimersByTime(40); });
    expect(recorder.state).toBe("recording");
    await act(async () => recorder.stop(true));

    // A microphone that sends nothing still shows listening after a second and a half.
    audio.state.level = 0;
    await act(async () => { void recorder.start(); });
    await act(async () => { grant(stream); });
    expect(recorder.state).toBe("requesting");
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(recorder.state).toBe("requesting");
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(recorder.state).toBe("recording");
    await act(async () => recorder.stop(true));
    await act(async () => host.unmount());
  } finally {
    vi.useRealTimers();
  }
});

it.each(["Escape", " ", "Enter", "Stop dictation", "Transcribe and send", "Cancel dictation"])("handles %j in the prompt's dictation controls", async action => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const audio = audioThatHears(.2);
  const onSend = vi.fn(), cancel = vi.fn(), showPreview = vi.fn();
  const startStream = vi.fn<StartRecorderStream>().mockReturnValue({ write: vi.fn(), finish: vi.fn(), cancel, showPreview });
  document.body.append(container);
  try {
    await act(async () => root!.render(<MicButton prompt localOnly startStream={startStream} onResult={result} onSend={onSend} />));
    const button = (name: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!;
    await act(async () => container.querySelector<HTMLButtonElement>(".mic-ready")!.click());
    expect(container.textContent).toContain("Starting dictation…");
    await act(async () => grant(stream));
    audio.feed(new Float32Array(16_000).fill(.2));
    now.mockReturnValue(2000);
    await act(async () => startStream.mock.calls[0]![1]({ type: "preview", text: "Keep this." }));
    expect(container.textContent).not.toContain("Keep this.");
    await act(async () => button("Show live transcription").click());
    expect(showPreview).toHaveBeenCalledWith(true);
    expect(container.textContent).toContain("Keep this.");
    await act(async () => button("Hide live transcription").click());
    expect(container.textContent).not.toContain("Keep this.");
    const row = container.querySelector(".mic-prompt")!;
    await act(async () => {
      if (["Escape", " ", "Enter"].includes(action)) row.dispatchEvent(new KeyboardEvent("keydown", { key: action, bubbles: true, cancelable: true }));
      else button(action).click();
    });
    expect(onSend).toHaveBeenCalledTimes(action === "Enter" || action === "Transcribe and send" ? 1 : 0);
    if (action === "Cancel dictation") {
      expect(cancel).toHaveBeenCalledOnce();
      expect(result).not.toHaveBeenCalled();
    } else expect(result).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ localOnly: true }));
  } finally { container.remove(); }
});

it("allows Send during transcription and keeps Cancel available while sending", async () => {
  const onSend = vi.fn(), cancel = vi.fn();
  const render = (sending: boolean) => act(async () => root!.render(
    <MicButton prompt transcribing sending={sending} onCancelTranscribe={cancel} onResult={result} onSend={onSend} />));
  await render(false);
  const send = () => container.querySelector<HTMLButtonElement>(".composer-send")!;
  await act(async () => send().click());
  await render(true);
  expect(send().disabled).toBe(true);
  await act(async () => send().click());
  expect(onSend).toHaveBeenCalledOnce();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Cancel transcription"]')!.click());
  expect(cancel).toHaveBeenCalledOnce();
});

it.each(["Stop", "Send", "Hold", "Edit", "Cancel", "Retry", "Change files"])("dictates into a settings prompt with a project behind it (%s)", async action => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const draftKey = "scarlet.skillMessage.v1/test";
  const input = createRef<HTMLTextAreaElement>();
  const sent = vi.fn();
  let finish!: (result: { text: string }) => void;
  const transcribe = vi.spyOn(api, "speechToText").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  if (action === "Retry") transcribe.mockRejectedValueOnce(new Error("Busy"));
  let files = ["logo"];
  function Editor() {
    const [draft] = useMessageDraft(draftKey);
    return <SettingsPrompt attachmentIds={files} draftKey={draftKey} inputRef={input} sendButton={createRef()}
      label="Answer" placeholder="Answer" edit={{ id: "question", state: "waiting_for_user", question: "Which color?" }}
      disabled={false} busy={false} canSend={!!draft} clearError={() => {}}
      onSend={async () => { sent(draft); }} />;
  }
  const type = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input.current, text);
    input.current!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const click = (label: string) => act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  document.body.append(container);
  try {
    await act(async () => root!.render(<MemoryRouter>
      <PageCovered.Provider value={true}><MicButton followHold onResult={result} /></PageCovered.Provider>
      <Editor />
    </MemoryRouter>));
    await type("Use");
    if (action === "Hold") await key("keydown");
    else await click("Dictate");
    await act(async () => grant(stream));
    expect(startRecording).toHaveBeenCalledOnce();
    now.mockReturnValue(2000);
    if (action === "Hold") await key("keyup");
    else if (action === "Cancel") await click("Cancel dictation");
    else await click(action === "Stop" ? "Stop dictation" : "Transcribe and send");
    expect(sent).not.toHaveBeenCalled();
    if (action === "Cancel") {
      expect(transcribe).not.toHaveBeenCalled();
      expect(input.current!.value).toBe("Use");
      return;
    }
    if (action === "Edit") await type("Try");
    if (action === "Change files") files = [];
    if (action === "Retry") await act(async () => container.querySelector<HTMLButtonElement>(".composer-retry")!.click());
    await act(async () => finish({ text: "blue." }));
    expect(input.current!.value).toBe(action === "Edit" ? "Try blue." : "Use blue.");
    if (action === "Send") expect(sent).toHaveBeenCalledExactlyOnceWith("Use blue.");
    else {
      expect(sent).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(input.current);
    }
  } finally {
    container.remove();
    localStorage.removeItem(draftKey);
  }
});
