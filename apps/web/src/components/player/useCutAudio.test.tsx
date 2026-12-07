// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../../stores/player";
import { AUDIO_PRIME_MS, AUDIO_REST_MS, useCutAudio } from "./useCutAudio";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

class Audio {
  state = "suspended";
  destination = {};
  gain = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
  oscillator = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn() };
  createGain = () => this.gain;
  createOscillator = () => this.oscillator;
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {});
}

it("opens the device when the editor comes to the video, and closes it two minutes after they leave it paused", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const output: Audio[] = [];
  vi.stubGlobal("AudioContext", vi.fn(function () { const audio = new Audio(); output.push(audio); return audio; }));
  const open = () => output.filter(audio => !audio.close.mock.calls.length);
  function Monitor({ review }: { review: boolean }) { useCutAudio({ visible: true, active: true, review }); return null; }
  const root = createRoot(document.createElement("div"));
  const show = (review: boolean) => act(async () => root.render(<Monitor review={review} />));
  try {
    await show(false);
    window.dispatchEvent(new Event("pointermove"));
    for (const event of ["loadstart", "click", "keydown"]) {
      vi.advanceTimersByTime(AUDIO_PRIME_MS - 1);
      window.dispatchEvent(new Event(event));
    }
    vi.advanceTimersByTime(AUDIO_PRIME_MS - 1);
    expect(open()).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(open()).toHaveLength(1);
    window.dispatchEvent(new Event("pointermove"));
    expect(open()).toHaveLength(1);
    const [device] = open();
    // Playing holds it however long nothing is pressed.
    usePlayerStore.setState({ playing: true });
    vi.advanceTimersByTime(3 * AUDIO_REST_MS);
    expect(open()).toEqual([device]);
    usePlayerStore.setState({ playing: false });
    vi.advanceTimersByTime(AUDIO_REST_MS);
    expect(open()).toEqual([]);
    // Review opens it again by itself, keeps the one device through to the video after, and never rests.
    await show(true);
    expect(open()).toHaveLength(1);
    const review = open()[0]!;
    expect(review.resume).not.toHaveBeenCalled();
    review.state = "running";
    window.dispatchEvent(new KeyboardEvent("keydown"));
    expect(review.resume).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3 * AUDIO_REST_MS);
    await show(false);
    expect(open()).toEqual([review]);
    vi.advanceTimersByTime(2 * AUDIO_REST_MS);
    expect(open()).toEqual([]);
  } finally { usePlayerStore.setState({ playing: false }); await act(() => root.unmount()); }
});

it("keeps one silent clock during review, retries it on user gesture, and closes a suspended clock on exit", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const output: Audio[] = [];
  vi.stubGlobal("AudioContext", vi.fn(function () { const audio = new Audio(); output.push(audio); return audio; }));
  function Monitor({ enabled }: { enabled: boolean }) { useCutAudio({ visible: enabled, active: enabled, review: enabled }); return null; }
  const root = createRoot(document.createElement("div"));
  const show = (enabled: boolean) => act(async () => root.render(<StrictMode><Monitor enabled={enabled} /></StrictMode>));
  try {
    await show(true);
    const last = output.at(-1)!;
    expect(output.filter(audio => !audio.close.mock.calls.length)).toEqual([last]);
    expect(last.gain.gain.value).toBe(0);
    expect(last.oscillator.connect).toHaveBeenCalledWith(last.gain);
    expect(last.gain.connect).toHaveBeenCalledWith(last.destination);
    expect(last.oscillator.start).toHaveBeenCalledOnce();
    // The clock starts the device asynchronously. An eager resume can block WebKit until it opens.
    expect(last.resume).not.toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent("keydown"));
    expect(last.resume).toHaveBeenCalledOnce();
    await show(false);
    expect(last.oscillator.stop).toHaveBeenCalledOnce();
    expect(last.close).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event("pointerdown"));
    expect(last.resume).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});

it("cancels a pending warm-up on exit and primes immediately if review opens first", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const make = vi.fn(function () { return new Audio(); });
  vi.stubGlobal("AudioContext", make);
  function Monitor({ visible, review, active }: { visible: boolean; review: boolean; active: boolean }) {
    useCutAudio({ visible, active, review, preparing: visible && !review });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const show = (visible: boolean, review = false, active = true) =>
    act(async () => root.render(<Monitor visible={visible} review={review} active={active} />));
  try {
    await show(true);
    await show(false);
    vi.advanceTimersByTime(AUDIO_PRIME_MS);
    expect(make).not.toHaveBeenCalled();
    await show(true);
    await show(true, false, false);
    vi.advanceTimersByTime(AUDIO_PRIME_MS);
    expect(make).not.toHaveBeenCalled();
    await show(true, true);
    expect(make).toHaveBeenCalledOnce();
    await show(true, false, false);
    await show(true);
    vi.advanceTimersByTime(AUDIO_PRIME_MS);
    expect(make).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});

it("ignores input in a panel after idle and never resumes a device on the gesture that creates it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const output: Audio[] = [];
  vi.stubGlobal("AudioContext", vi.fn(function () { const audio = new Audio(); output.push(audio); return audio; }));
  function Monitor({ active }: { active: boolean }) { useCutAudio({ visible: true, active, review: false }); return null; }
  const root = createRoot(document.createElement("div"));
  const show = (active: boolean) => act(async () => root.render(<Monitor active={active} />));
  try {
    await show(true);
    vi.advanceTimersByTime(AUDIO_PRIME_MS);
    await show(false);
    vi.advanceTimersByTime(AUDIO_REST_MS);
    expect(output[0]!.close).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event("pointermove"));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(output).toHaveLength(1);
    await show(true);
    window.dispatchEvent(new Event("pointerdown"));
    expect(output).toHaveLength(2);
    expect(output[1]!.resume).not.toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent("keydown"));
    expect(output[1]!.resume).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});

it("reuses a running silent clock across panels and project switches, then releases it when left unused or hidden", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const output: Audio[] = [];
  vi.stubGlobal("AudioContext", vi.fn(function () {
    const audio = new Audio();
    audio.state = "running";
    output.push(audio);
    return audio;
  }));
  function Monitor({ active }: { active: boolean }) { useCutAudio({ visible: true, active, review: false }); return null; }
  const root = createRoot(document.createElement("div"));
  const show = (on: boolean) => act(async () => root.render(on ? <Monitor active /> : null));
  try {
    await show(true);
    vi.advanceTimersByTime(AUDIO_PRIME_MS);
    await act(async () => root.render(<Monitor active={false} />));
    await show(true);
    expect(output).toHaveLength(1);
    await show(false);
    vi.advanceTimersByTime(3000);
    await show(true);
    vi.advanceTimersByTime(20_000);
    expect(output).toHaveLength(1);
    expect(output[0]!.close).not.toHaveBeenCalled();
    await show(false);
    vi.advanceTimersByTime(20_000);
    expect(output[0]!.close).toHaveBeenCalledOnce();
    await show(true);
    vi.advanceTimersByTime(AUDIO_PRIME_MS);
    await show(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(output[1]!.close).toHaveBeenCalledOnce();
  } finally {
    await act(() => root.unmount());
    vi.advanceTimersByTime(20_000);
  }
});

it("closes a running clock as soon as the window is hidden, even during review", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const audio = new Audio();
  audio.state = "running";
  vi.stubGlobal("AudioContext", vi.fn(function () { return audio; }));
  function Monitor({ visible }: { visible: boolean }) {
    useCutAudio({ visible, active: true, review: visible });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Monitor visible />));
    expect(audio.oscillator.start).toHaveBeenCalledOnce();
    hidden.mockReturnValue(true);
    await act(async () => root.render(<Monitor visible={false} />));
    expect(audio.oscillator.disconnect).toHaveBeenCalledOnce();
    expect(audio.gain.disconnect).toHaveBeenCalledOnce();
    expect(audio.close).toHaveBeenCalledOnce();
  } finally {
    await act(() => root.unmount());
    hidden.mockRestore();
  }
});
