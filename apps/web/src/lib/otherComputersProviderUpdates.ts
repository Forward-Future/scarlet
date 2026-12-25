import { useSyncExternalStore } from "react";
import {
  isVersionAtLeast,
  type ComputerProviderUpdates,
  type ProviderUpdateStartResult,
  type UpdatableProvider,
} from "@scarlet/shared";
import { ScarletApiError } from "@scarlet/shared/clientTransport";
import { errorMessage } from "./client";
import { onDeviceRefresh } from "./deviceRefresh";
import { deviceCall, devicesAvailable } from "./linkedDevices";

const POLL_MS = 60_000;
const ACTIVE_POLL_MS = 2_500;
/** Slightly past the desktop CLI updater's 45-minute limit (`INSTALL_LIMIT`). */
const RUN_TIMEOUT_MS = 46 * 60_000;
const MAX_UNREPORTED_MISSES = 3;

export interface LinkedProviderOffer {
  id: string;
  name: string;
  latestVersion: string;
}

export interface RemoteProviderUpdateSummary {
  updated: string[];
  current: string[];
  issues: { name: string; error: string }[];
}

type StartResponse = {
  computers: ComputerProviderUpdates[];
  results: ProviderUpdateStartResult[];
};

const EMPTY: ComputerProviderUpdates[] = [];
let computers: ComputerProviderUpdates[] = EMPTY;
let timer: ReturnType<typeof setTimeout> | undefined;
let inFlight: Promise<ComputerProviderUpdates[] | null> | undefined;
let inFlightFresh: Promise<ComputerProviderUpdates[] | null> | undefined;
let unsubscribe: (() => void) | undefined;
const listeners = new Set<() => void>();

function publish(next: ComputerProviderUpdates[]) {
  if (JSON.stringify(next) === JSON.stringify(computers)) return;
  computers = next;
  listeners.forEach(listener => listener());
}

function anyUpdating(list: readonly ComputerProviderUpdates[]) {
  return list.some(c => Object.values(c.providers).some(state => state?.updating));
}

function schedule() {
  clearTimeout(timer);
  if (!listeners.size || !devicesAvailable) return;
  const active = anyUpdating(computers);
  timer = setTimeout(() => void refreshLinkedProviderUpdates(active), active ? ACTIVE_POLL_MS : POLL_MS);
}

/** Read provider CLI update status from every same-account linked computer. */
export async function refreshLinkedProviderUpdates(fresh = false): Promise<ComputerProviderUpdates[] | null> {
  if (!devicesAvailable) return null;
  if (fresh && inFlightFresh) return inFlightFresh;
  if (!fresh && (inFlightFresh || inFlight)) return inFlightFresh ?? inFlight!;
  const run = (async () => {
    try {
      const reply = await deviceCall<{ computers: ComputerProviderUpdates[] }>(
        fresh ? "/provider-updates?fresh=1" : "/provider-updates",
        "GET",
      );
      publish(reply.computers);
      return reply.computers;
    } catch {
      return null;
    } finally {
      if (fresh) inFlightFresh = undefined;
      else inFlight = undefined;
      schedule();
    }
  })();
  if (fresh) inFlightFresh = run;
  else inFlight = run;
  return run;
}

function subscribe(listener: () => void) {
  if (!devicesAvailable) return () => {};
  listeners.add(listener);
  if (listeners.size === 1) {
    void refreshLinkedProviderUpdates(false);
    unsubscribe = onDeviceRefresh(() => void refreshLinkedProviderUpdates(false));
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      clearTimeout(timer);
      unsubscribe?.();
      unsubscribe = undefined;
    }
  };
}

/** Live provider CLI update status across the editor's same-account linked computers. */
export function useOtherComputersProviderUpdates(): ComputerProviderUpdates[] {
  return useSyncExternalStore(subscribe, () => computers, () => EMPTY);
}

/** Same-account linked computers that currently offer an in-place update for `provider`. */
export function linkedProviderOffers(list: readonly ComputerProviderUpdates[], provider: UpdatableProvider): LinkedProviderOffer[] {
  const offers: LinkedProviderOffer[] = [];
  for (const computer of list) {
    const state = computer.providers[provider];
    if (state?.installed && state.updatable && !state.updating && state.latestVersion) {
      offers.push({ id: computer.id, name: computer.name, latestVersion: state.latestVersion });
    }
  }
  return offers;
}

/** Names of same-account linked computers currently updating `provider`. */
export function linkedProviderUpdating(list: readonly ComputerProviderUpdates[], provider: UpdatableProvider): string[] {
  return list.filter(computer => computer.providers[provider]?.updating).map(computer => computer.name);
}

/** Concise plain-language list of computer names for status lines and tooltips. */
export function formatComputerNames(names: readonly string[]): string {
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.length} computers`;
}

/** Ask every eligible same-account linked computer to update `provider` and wait until each reports back. */
export async function runRemoteProviderUpdate(
  provider: UpdatableProvider,
  targetVersion: string,
  onWaiting: (names: string[]) => void,
  pollMs = ACTIVE_POLL_MS,
): Promise<RemoteProviderUpdateSummary> {
  const empty: RemoteProviderUpdateSummary = { updated: [], current: [], issues: [] };
  if (!devicesAvailable) return empty;
  let started: StartResponse;
  try {
    started = await deviceCall<StartResponse>("/provider-updates/start", "POST", { provider, targetVersion });
  } catch (err) {
    if (err instanceof ScarletApiError && err.status === 503) return empty;
    return { updated: [], current: [], issues: [{ name: "Other computers", error: errorMessage(err) }] };
  }
  publish(started.computers);
  const startedAt = Date.now();
  const pending = new Map<string, { name: string; requestId: string; misses: number }>();
  const updated: string[] = [];
  const current: string[] = [];
  const issues: { name: string; error: string }[] = [];
  for (const item of started.results) {
    if (item.status === "started" && item.requestId) {
      pending.set(item.id, { name: item.name, requestId: item.requestId, misses: 0 });
    } else {
      issues.push({ name: item.name, error: item.error || "Couldn’t update on that computer." });
    }
  }

  const reconcile = (list: readonly ComputerProviderUpdates[]) => {
    for (const [peerId, item] of pending) {
      const computer = list.find(c => c.id === peerId);
      if (!computer) {
        issues.push({ name: item.name, error: "Lost connection before the update finished." });
        pending.delete(peerId);
        continue;
      }
      if (computer.unavailable === "offline") {
        issues.push({ name: item.name, error: "Went offline before the update finished." });
        pending.delete(peerId);
        continue;
      }
      if (computer.unavailable === "unsupported") {
        issues.push({ name: item.name, error: "Update Scarlet there to update providers together." });
        pending.delete(peerId);
        continue;
      }
      // Reconnecting is a check of the link still under way: one missed answer, with the update going on there.
      if (computer.unavailable === "unreported" || computer.unavailable === "reconnecting") {
        item.misses++;
        if (item.misses >= MAX_UNREPORTED_MISSES) {
          issues.push({ name: item.name, error: "Lost connection before the update finished." });
          pending.delete(peerId);
        }
        continue;
      }
      item.misses = 0;
      const state = computer.providers[provider];
      if (state?.requestId === item.requestId) {
        if (state.outcome === "updated") {
          updated.push(item.name);
          pending.delete(peerId);
        } else if (state.outcome === "current") {
          current.push(item.name);
          pending.delete(peerId);
        } else if (state.outcome === "not_installed") {
          pending.delete(peerId);
        } else if (state.outcome === "failed") {
          issues.push({ name: item.name, error: state.error || "The update didn’t finish." });
          pending.delete(peerId);
        }
      } else if (state && !state.updating && !state.latestVersion && state.version && isVersionAtLeast(state.version, targetVersion)) {
        updated.push(item.name);
        pending.delete(peerId);
      } else {
        issues.push({ name: item.name, error: "Couldn’t confirm the update on that computer." });
        pending.delete(peerId);
      }
      if (pending.has(peerId) && Date.now() - startedAt > RUN_TIMEOUT_MS) {
        issues.push({ name: item.name, error: "Timed out waiting for the update to finish." });
        pending.delete(peerId);
      }
    }
  };

  reconcile(started.computers);
  while (pending.size > 0) {
    onWaiting([...pending.values()].map(p => p.name));
    await new Promise(resolve => setTimeout(resolve, pollMs));
    const latest = await refreshLinkedProviderUpdates(true);
    if (!latest) {
      for (const [peerId, item] of pending) {
        item.misses++;
        if (item.misses >= MAX_UNREPORTED_MISSES) {
          issues.push({ name: item.name, error: "Couldn’t check progress on that computer." });
          pending.delete(peerId);
        }
      }
    } else {
      reconcile(latest);
    }
  }
  onWaiting([]);
  return { updated, current, issues };
}

/** Reset module cache between unit tests. */
export function resetOtherComputersProviderUpdatesForTest() {
  clearTimeout(timer);
  timer = undefined;
  inFlight = undefined;
  inFlightFresh = undefined;
  unsubscribe?.();
  unsubscribe = undefined;
  computers = EMPTY;
  listeners.clear();
}
