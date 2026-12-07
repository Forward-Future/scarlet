import { useSyncExternalStore } from "react";
import { desktop, type UpdateSource, type UpdateStatus } from "./desktop";

const NONE: UpdateStatus = { ready: null, building: null };
const POLL_MS = 5000;

let enabled = false;
let source: UpdateSource | null = null;
let status = NONE;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

// One round of asking at a time: a read overtaken by a newer one (shown again, or asked to look now) ends there.
let round = 0;

async function poll() {
  const mine = ++round;
  const next = await desktop.updateStatus().catch(() => NONE);
  if (mine !== round || !listeners.size) return;
  // The same answer keeps the same object, so nothing draws again until the updater has something new to say.
  if (JSON.stringify(next) !== JSON.stringify(status)) {
    status = next;
    listeners.forEach(listener => listener());
  }
  timer = setTimeout(poll, POLL_MS);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (enabled && listeners.size === 1) void poll();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { clearTimeout(timer); timer = undefined; }
  };
}

/**
 * Only an installed app that something updates has updates to show: a release, from the manifest it was built with,
 * or a build from source that the local main updater looks after.
 */
export function enableUpdateStatus(from: UpdateSource = "local") { enabled = true; source = from; }

/** Where this copy gets its updates, or null when it gets none. */
export function updateSource(): UpdateSource | null { return enabled ? source : null; }

/** What the updater has for this app: a build under way, and a verified one that installs on restart. */
export function useUpdateStatus(): UpdateStatus {
  return useSyncExternalStore(subscribe, () => status);
}

/** Ask again now, after a restart was refused: the build it offered may be gone. */
export function refreshUpdateStatus() {
  if (!enabled || !listeners.size) return;
  clearTimeout(timer);
  void poll();
}

// Startup needs the updater before the editor loads. Keep its calculation independent of the editor schemas.
export { buildPercent } from "@scarlet/shared/devices";
