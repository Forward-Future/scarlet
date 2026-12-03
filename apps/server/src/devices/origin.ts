import { AsyncLocalStorage } from "node:async_hooks";

/** Set on what another of the editor's computers asks for (links.ts). It only takes permissions away, so it needs no proof. */
export const PEER_HEADER = "x-scarlet-peer";

const asking = new AsyncLocalStorage<{ linked: boolean }>();

/** Whether this was asked for on another of the editor's computers: by that computer, or by a run of a request sent from it. */
export const fromLinkedComputer = () => asking.getStore()?.linked ?? false;

export async function askedFrom<T>(linked: boolean, run: () => Promise<T>): Promise<T> {
  const caller = { linked };
  // What the request leaves running, such as a queue it woke, then works for everyone.
  try { return await asking.run(caller, run); } finally { caller.linked = false; }
}
