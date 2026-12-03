import { useSyncExternalStore } from "react";
import type { ComputerUpdate } from "@scarlet/shared";
import { deviceCall, devicesAvailable } from "./linkedDevices";

/** How often the editor's other computers are asked what they have ready, and how often while one restarts. */
const POLL_MS = 60_000;
const RESTARTING_POLL_MS = 4_000;

let computers: ComputerUpdate[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let round = 0;
const listeners = new Set<() => void>();

function publish(next: ComputerUpdate[]) {
  if (JSON.stringify(next) === JSON.stringify(computers)) return;
  computers = next;
  listeners.forEach(listener => listener());
}

function schedule() {
  clearTimeout(timer);
  if (!listeners.size) return;
  timer = setTimeout(poll, computers.some(computer => computer.restarting) ? RESTARTING_POLL_MS : POLL_MS);
}

async function poll() {
  const mine = ++round;
  const next = await deviceCall<{ computers: ComputerUpdate[] }>("/updates").then(reply => reply.computers, () => computers);
  if (mine !== round) return;
  publish(next);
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
 * The editor's other computers that have a Scarlet update ready, as T3 Code offers them: each one's own update,
 * downloaded and verified there, which it installs when asked from here, closing and opening again by itself.
 */
export function useOtherComputersUpdate() {
  const all = useSyncExternalStore(subscribe, () => computers);
  return {
    /** Ready, and can restart into it when asked from here. */
    ready: all.filter(computer => !computer.restarting && !computer.blocked),
    /** Asked from here, and not back on the new version yet. */
    restarting: all.filter(computer => computer.restarting),
    /** Ready, but only someone at that computer can install it. */
    blocked: all.filter(computer => computer.blocked && !computer.restarting),
  };
}

/** Ask these computers (or every one that can) to restart into their update. Says which couldn't. */
export async function updateOtherComputers(ids?: string[]): Promise<ComputerUpdate[]> {
  round++;
  const next = await deviceCall<{ computers: ComputerUpdate[] }>("/updates/restart", "POST", ids ? { ids } : {}).then(reply => reply.computers);
  publish(next);
  schedule();
  return next.filter(computer => computer.error && !computer.restarting);
}

/** "Mac Studio", "Mac Studio and MacBook Pro", "Mac Studio, iMac and MacBook Pro". */
export function computerNames(list: Pick<ComputerUpdate, "name">[]) {
  const names = list.map(computer => computer.name);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";
}
