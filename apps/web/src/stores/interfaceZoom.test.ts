// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop } from "../lib/desktop";
import { changeInterfaceZoom, interfaceScale, startInterfaceZoom, useInterfaceZoom } from "./interfaceZoom";

let stop: (() => void) | undefined;
const key = "scarlet.interfaceZoom";

beforeEach(() => {
  vi.spyOn(desktop, "setInterfaceZoom").mockResolvedValue();
});
afterEach(() => {
  stop?.();
  vi.restoreAllMocks();
  useInterfaceZoom.setState(useInterfaceZoom.getInitialState());
  localStorage.removeItem(key);
  document.documentElement.style.removeProperty("--interface-zoom");
  document.body.replaceChildren();
});

it("restores this computer's zoom and keeps window-button spacing and drop coordinates in sync", async () => {
  localStorage.setItem(key, "120");
  stop = startInterfaceZoom("macos");
  await vi.waitFor(() => expect(interfaceScale()).toBe(1.2));
  expect(desktop.setInterfaceZoom).toHaveBeenCalledExactlyOnceWith(1.2);
  expect(document.documentElement.style.getPropertyValue("--interface-zoom")).toBe("1.2");
  await changeInterfaceZoom("reset");
  expect(interfaceScale()).toBe(1);
  expect(localStorage.getItem(key)).toBe("100");
});

it.each(["garbage", "0", "75", "220"])("ignores a damaged preference of %s", async saved => {
  localStorage.setItem(key, saved);
  stop = startInterfaceZoom("linux");
  await changeInterfaceZoom("reset");
  expect(interfaceScale()).toBe(1);
  expect(desktop.setInterfaceZoom).not.toHaveBeenCalled();
});

it("handles zoom in a focused dialog without sending modified keys to the editor", async () => {
  stop = startInterfaceZoom("windows");
  const dialog = document.createElement("dialog");
  const input = document.createElement("input");
  dialog.append(input);
  document.body.append(dialog);
  dialog.showModal();
  input.focus();
  const seen = vi.fn();
  input.addEventListener("keydown", seen);
  function press(key: string, ctrlKey = true) {
    const event = new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  }
  expect(press("=")).toBe(true);
  expect(press("+")).toBe(true);
  expect(press("-")).toBe(true);
  expect(press("0")).toBe(true);
  expect(seen).not.toHaveBeenCalled();
  expect(press("0", false)).toBe(false);
  expect(seen).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(desktop.setInterfaceZoom).toHaveBeenCalledTimes(4));
  expect(vi.mocked(desktop.setInterfaceZoom).mock.calls).toEqual([[1.1], [1.2], [1.1], [1]]);
  expect(document.activeElement).toBe(input);
});

it("stops at both limits even with repeated shortcuts", async () => {
  await Promise.all(Array.from({ length: 10 }, () => changeInterfaceZoom("in")));
  expect(interfaceScale()).toBe(1.4);
  await Promise.all(Array.from({ length: 10 }, () => changeInterfaceZoom("out")));
  expect(interfaceScale()).toBe(0.7);
  expect(desktop.setInterfaceZoom).toHaveBeenCalledTimes(11);
});

it("keeps the last applied size on a native failure and lets the editor retry", async () => {
  await changeInterfaceZoom("out");
  vi.mocked(desktop.setInterfaceZoom).mockRejectedValueOnce(new Error("unavailable"));
  await changeInterfaceZoom("in");
  expect(useInterfaceZoom.getState()).toEqual({ percent: 90, failed: true });
  expect(localStorage.getItem(key)).toBe("90");
  await changeInterfaceZoom("in");
  expect(useInterfaceZoom.getState()).toEqual({ percent: 100, failed: false });
});
