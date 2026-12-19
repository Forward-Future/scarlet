// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { player } from "../../lib/player";
import { usePlayerStore } from "../../stores/player";
import { PlaybackSpeed } from "./PlaybackSpeed";

const initial = usePlayerStore.getState();
afterEach(() => {
  usePlayerStore.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("toggles between 1× and 2× in one click, returns any other speed or shuttle to 1×, and opens the menu from the arrow", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<PlaybackSpeed playable />));

  const toggle = host.querySelector<HTMLButtonElement>(".playback-speed-toggle")!;
  const trigger = host.querySelector<HTMLButtonElement>(".playback-speed-trigger")!;
  const panel = () => host.querySelector<HTMLElement>(".playback-speed-panel");

  expect([toggle.textContent, toggle.title, toggle.getAttribute("aria-pressed"), toggle.hasAttribute("data-active")])
    .toEqual(["1×", "Play at 2×", "false", false]);
  expect(panel()).toBeNull();

  // One click jumps straight to 2× and marks the button active.
  await act(async () => toggle.click());
  expect([usePlayerStore.getState().rate, toggle.textContent, toggle.title, toggle.getAttribute("aria-pressed"), toggle.hasAttribute("data-active")])
    .toEqual([2, "2×", "Back to 1×", "true", true]);
  expect(panel()).toBeNull();

  // Clicking again drops straight back to 1×.
  await act(async () => toggle.click());
  expect([usePlayerStore.getState().rate, toggle.textContent, toggle.title, toggle.getAttribute("aria-pressed"), toggle.hasAttribute("data-active")])
    .toEqual([1, "1×", "Play at 2×", "false", false]);

  // Any other custom rate (like 1.5× or 0.25×) also drops back to 1× in one click.
  await act(async () => player.setRate(1.5));
  expect([toggle.textContent, toggle.title, toggle.hasAttribute("data-active")]).toEqual(["1.5×", "Back to 1×", true]);
  await act(async () => toggle.click());
  expect([usePlayerStore.getState().rate, toggle.textContent]).toEqual([1, "1×"]);

  await act(async () => player.setRate(0.25));
  expect([toggle.textContent, toggle.title, toggle.hasAttribute("data-active")]).toEqual(["0.25×", "Back to 1×", true]);
  await act(async () => toggle.click());
  expect([usePlayerStore.getState().rate, toggle.textContent]).toEqual([1, "1×"]);

  // An active J/K/L shuttle shows the shuttle rate and returns to 1× on click.
  const setRate = vi.spyOn(player, "setRate");
  await act(async () => usePlayerStore.setState({ rate: 1, shuttleRate: -2 }));
  expect([toggle.textContent, toggle.title, toggle.hasAttribute("data-active")]).toEqual(["−2×", "Back to 1×", true]);
  await act(async () => toggle.click());
  expect(setRate).toHaveBeenCalledWith(1);
  expect([usePlayerStore.getState().rate, usePlayerStore.getState().shuttleRate]).toEqual([1, 0]);

  // The arrow button opens the speed popover, and clicking the toggle closes it cleanly.
  await act(async () => trigger.click());
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(panel()).not.toBeNull();
  await act(async () => toggle.click());
  expect([usePlayerStore.getState().rate, panel(), trigger.getAttribute("aria-expanded")]).toEqual([2, null, "false"]);

  await act(async () => root.unmount());
  host.remove();
});

it("disables the 1-click toggle when playback is unavailable while keeping the speed menu accessible", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<PlaybackSpeed playable={false} />));

  const toggle = host.querySelector<HTMLButtonElement>(".playback-speed-toggle")!;
  const trigger = host.querySelector<HTMLButtonElement>(".playback-speed-trigger")!;
  expect(toggle.disabled).toBe(true);
  expect(trigger.disabled).toBe(false);

  await act(async () => toggle.click());
  expect(usePlayerStore.getState().rate).toBe(1);

  await act(async () => trigger.click());
  expect(host.querySelector(".playback-speed-panel")).not.toBeNull();

  await act(async () => root.unmount());
  host.remove();
});
