// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../../stores/player";
import { MuteButton } from "./MuteButton";

const initial = usePlayerStore.getState();
afterEach(() => { localStorage.clear(); usePlayerStore.setState(initial, true); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("mutes and unmutes the player, and names what the next press does", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<MuteButton />));
  const button = host.querySelector("button")!;
  expect(button.getAttribute("aria-label")).toBe("Mute");
  await act(async () => button.click());
  expect([usePlayerStore.getState().muted, button.getAttribute("aria-label")]).toEqual([true, "Unmute"]);
  await act(async () => button.click());
  expect([usePlayerStore.getState().muted, button.getAttribute("aria-label")]).toEqual([false, "Mute"]);
  await act(async () => root.unmount());
});

it("remembers mute and the speed shortcut across restarts, while playback and shuttle stay stopped", async () => {
  usePlayerStore.getState().setMuted(true);
  usePlayerStore.getState().setSpeedUpRate(1.75);
  usePlayerStore.setState({ playing: true, shuttleRate: -2 });
  vi.resetModules();
  const restarted = (await import("../../stores/player")).usePlayerStore;
  expect(restarted.getState()).toMatchObject({ muted: true, speedUpRate: 1.75, playing: false, shuttleRate: 0 });
  restarted.getState().setMuted(false);
  vi.resetModules();
  expect((await import("../../stores/player")).usePlayerStore.getState().muted).toBe(false);
});

it("still lets the editor mute when storage is unavailable", async () => {
  const denied = () => { throw new DOMException("unavailable", "SecurityError"); };
  vi.spyOn(localStorage, "getItem").mockImplementation(denied);
  vi.spyOn(localStorage, "setItem").mockImplementation(denied);
  vi.spyOn(localStorage, "removeItem").mockImplementation(denied);
  vi.resetModules();
  const restarted = (await import("../../stores/player")).usePlayerStore;
  expect(restarted.getState().muted).toBe(false);
  restarted.getState().setMuted(true);
  expect(restarted.getState().muted).toBe(true);
  restarted.getState().setMuted(false);
  expect(restarted.getState().muted).toBe(false);
});
