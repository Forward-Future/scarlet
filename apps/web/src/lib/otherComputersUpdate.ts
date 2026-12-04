import { useSyncExternalStore } from "react";
import type { ComputerUpdate } from "@scarlet/shared";
import { deviceCall, devicesAvailable } from "./linkedDevices";

/** How often the editor's other computers are asked what they have ready, and how often while one restarts. */
const POLL_MS = 60_000;
const RESTARTING_POLL_MS = 4_000;

type ReadyComputer = ComputerUpdate & { ready: string };

export function canUpdate(computer: ComputerUpdate): computer is ReadyComputer {
  return !!computer.ready && !computer.restarting && !computer.blocked && !computer.unavailable;
}

let state = { computers: [] as ComputerUpdate[], pending: [] as string[], error: "" };
let timer: ReturnType<typeof setTimeout> | undefined;
let round = 0;
const listeners = new Set<() => void>();

function publish(patch: Partial<typeof state>) {
  state = { ...state, ...patch };
  listeners.forEach(listener => listener());
}

function schedule() {
  clearTimeout(timer);
  if (!listeners.size) return;
  timer = setTimeout(poll, state.computers.some(computer => computer.restarting) ? RESTARTING_POLL_MS : POLL_MS);
}

async function poll() {
  if (state.pending.length) return;
  const mine = ++round;
  const next = await deviceCall<{ computers: ComputerUpdate[] }>("/updates").then(reply => reply.computers, () => state.computers);
  if (mine !== round) return;
  if (JSON.stringify(next) !== JSON.stringify(state.computers)) publish({ computers: next });
  schedule();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (devicesAvailable && listeners.size === 1) {
    void poll();
    window.addEventListener("scarlet:device-change", poll);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      clearTimeout(timer);
      window.removeEventListener("scarlet:device-change", poll);
    }
  };
}

/**
 * The editor's linked computers and the updates ready on them. Each one installs its own update,
 * downloaded and verified there, when asked from here.
 */
export function useOtherComputersUpdate() {
  const { computers: all, pending, error } = useSyncExternalStore(subscribe, () => state);
  const ready = all.filter(canUpdate);
  return {
    computers: all,
    refresh: poll,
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
  if (state.pending.length) return false;
  round++;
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

/** "Mac Studio", "Mac Studio and MacBook Pro", "Mac Studio, iMac and MacBook Pro". */
export function computerNames(list: Pick<ComputerUpdate, "name">[]) {
  const names = list.map(computer => computer.name);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";
}
