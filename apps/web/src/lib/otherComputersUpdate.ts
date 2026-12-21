import { useSyncExternalStore } from "react";
import type { ComputerUpdate, DeviceIdentity } from "@scarlet/shared";
import { onDeviceRefresh } from "./deviceRefresh";
import { deviceCall, devicesAvailable, rememberLocalComputer } from "./linkedDevices";

/** Read status more often during checks, preparation and restarts. */
const POLL_MS = 60_000;
const CHECKING_POLL_MS = 2_000;
const ACTIVE_POLL_MS = 4_000;

type ReadyComputer = ComputerUpdate & { ready: string };

export function canUpdate(computer: ComputerUpdate): computer is ReadyComputer {
  return !!computer.ready && !computer.restarting && !computer.blocked && !computer.unavailable;
}

export function waitingForUpdate(computer: ComputerUpdate) {
  return (computer.preparingPercent != null || computer.check === "available")
    && !computer.ready && !computer.unavailable && !computer.blocked && !computer.error;
}

let state = { requestingCheck: false, computers: [] as ComputerUpdate[], pending: [] as string[], error: "" };
let timer: ReturnType<typeof setTimeout> | undefined;
let round = 0;
let inFlightPoll: Promise<void> | undefined;
let unsubscribe: (() => void) | undefined;
const listeners = new Set<() => void>();

function publish(patch: Partial<typeof state>) {
  state = { ...state, ...patch };
  listeners.forEach(listener => listener());
}

function schedule() {
  clearTimeout(timer);
  if (!listeners.size) return;
  const checking = state.computers.some(computer => computer.check === "checking");
  const active = state.computers.some(c => c.restarting || waitingForUpdate(c));
  timer = setTimeout(poll, checking ? CHECKING_POLL_MS : active ? ACTIVE_POLL_MS : POLL_MS);
}

// Opening Updates only reads status. Only a deliberate Check asks each app to contact its updater.
const poll = () => inFlightPoll ?? readComputers(false);
async function readComputers(check: boolean) {
  if (!devicesAvailable || state.pending.length || state.requestingCheck) return;
  const mine = ++round;
  if (check) {
    inFlightPoll = undefined;
    publish({ requestingCheck: true, error: "" });
  }
  const run = (async () => {
    try {
      const { device, computers } = await deviceCall<{ device?: DeviceIdentity; computers: ComputerUpdate[] }>(
        check ? "/updates/check" : "/updates", check ? "POST" : "GET",
      );
      if (device?.name) rememberLocalComputer?.(device);
      if (mine !== round) return;
      if (check || JSON.stringify(computers) !== JSON.stringify(state.computers)) publish({ computers, requestingCheck: false });
    } catch {
      if (mine !== round) return;
      if (check || state.computers.some(c => c.check === "checking")) {
        publish({ requestingCheck: false, error: "Couldn’t check your other computers. Try again.",
          computers: state.computers.map(c => c.check === "checking" ? { ...c, check: "failed" } : c) });
      }
    } finally {
      if (mine === round) {
        if (!check) inFlightPoll = undefined;
        schedule();
      }
    }
  })();
  if (!check) inFlightPoll = run;
  return run;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (devicesAvailable && listeners.size === 1) {
    void poll();
    unsubscribe = onDeviceRefresh(poll);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      clearTimeout(timer);
      unsubscribe?.();
    }
  };
}

/**
 * The editor's linked computers and the updates ready on them. Each one installs its own update,
 * downloaded and verified there, when asked from here.
 */
export function useOtherComputersUpdate() {
  const { computers: all, pending, error, requestingCheck } = useSyncExternalStore(subscribe, () => state);
  const ready = all.filter(canUpdate);
  return {
    computers: all,
    refresh: poll,
    check: () => readComputers(true),
    checking: requestingCheck || all.some(computer => computer.check === "checking"),
    visible: all.length > 0 || !!error,
    /** Ready, and can restart into it when asked from here. */
    ready,
    asking: pending.length > 0,
    pending,
    error,
    clearError: () => { if (state.error) publish({ error: "" }); },
    request: () => updateOtherComputers(ready),
    requestOne: (computer: ReadyComputer) => updateOtherComputers([computer]),
  };
}

/** A failed or missing target keeps the initiating app open so the editor can see what happened. */
async function updateOtherComputers(selected: ReadyComputer[]): Promise<boolean> {
  if (state.pending.length || state.requestingCheck) return false;
  round++;
  inFlightPoll = undefined;
  clearTimeout(timer);
  publish({ pending: selected.map(computer => computer.id), error: "" });
  try {
    const offers = selected.map(({ id, ready, release }) => ({ id, ready, release }));
    const result = await deviceCall<{ computers: ComputerUpdate[]; failures?: { name: string; error: string }[] }>(
      "/updates/restart", "POST", { ids: offers.map(offer => offer.id), offers },
    );
    // Older engines only return the list. A selected computer disappearing from it is unconfirmed.
    const failures = result.failures ?? selected.flatMap(computer => {
      const updated = result.computers.find(item => item.id === computer.id);
      return updated?.restarting ? [] : [{ name: computer.name, error: updated?.error ?? updated?.blocked ?? "Couldn’t confirm the restart." }];
    });
    publish({ computers: result.computers, error: failures.map(item => `${item.name}: ${item.error}`).join(" ") });
    return failures.length === 0;
  } catch (error) {
    publish({ error: error instanceof Error ? error.message : String(error) });
    return false;
  } finally {
    publish({ pending: [] });
    schedule();
  }
}
