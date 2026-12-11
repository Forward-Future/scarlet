import { create } from "zustand";
import { desktop, type DesktopPlatform } from "../lib/desktop";
import { interfaceZoomShortcut } from "./shortcuts";

const STORAGE_KEY = "scarlet.interfaceZoom";
export const MIN_INTERFACE_ZOOM = 70;
// At 140% even the smallest desktop window stays above the workspace's 768px breakpoint.
export const MAX_INTERFACE_ZOOM = 140;
const STEP = 10;

export const useInterfaceZoom = create(() => ({ percent: 100, failed: false }));

export function interfaceScale() {
  return useInterfaceZoom.getState().percent / 100;
}

function savedZoom() {
  try {
    const value = Number(localStorage.getItem(STORAGE_KEY));
    if (value >= MIN_INTERFACE_ZOOM && value <= MAX_INTERFACE_ZOOM && value % STEP === 0) return value;
  } catch { /* Keep the default when this window can't read preferences. */ }
  return 100;
}

async function applyZoom(percent: number) {
  if (percent === useInterfaceZoom.getState().percent) return;
  const factor = percent / 100;
  try {
    await desktop.setInterfaceZoom(factor);
  } catch {
    useInterfaceZoom.setState({ failed: true });
    return;
  }
  document.documentElement.style.setProperty("--interface-zoom", String(factor));
  useInterfaceZoom.setState({ percent, failed: false });
  try { localStorage.setItem(STORAGE_KEY, String(percent)); } catch { /* Still works for this session. */ }
}

// A held shortcut can repeat before the window has applied the previous step.
let pending = Promise.resolve();
export function changeInterfaceZoom(action: "in" | "out" | "reset") {
  pending = pending.then(() => {
    const { percent } = useInterfaceZoom.getState();
    if (action === "reset") return applyZoom(100);
    const next = percent + (action === "in" ? STEP : -STEP);
    return applyZoom(Math.max(MIN_INTERFACE_ZOOM, Math.min(MAX_INTERFACE_ZOOM, next)));
  });
  return pending;
}

export function startInterfaceZoom(platform: DesktopPlatform) {
  pending = pending.then(() => applyZoom(savedZoom()));
  const onKeyDown = (event: KeyboardEvent) => {
    const action = interfaceZoomShortcut(event, platform === "macos");
    if (!action) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void changeInterfaceZoom(action);
  };
  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}
