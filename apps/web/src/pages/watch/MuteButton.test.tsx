// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../../stores/player";
import { MuteButton } from "./MuteButton";

const initial = usePlayerStore.getState();
afterEach(() => { usePlayerStore.setState(initial, true); vi.unstubAllGlobals(); });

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
