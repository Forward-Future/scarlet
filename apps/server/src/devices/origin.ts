import { AsyncLocalStorage } from "node:async_hooks";

/** Set on what another of the editor's computers asks for (links.ts). It only takes permissions away, so it needs no proof. */
export const PEER_HEADER = "x-scarlet-peer";
/** Set on requests from an approved peer with a different Tailscale owner. Only takes permissions away, so it needs no proof. */
export const EXTERNAL_PEER_HEADER = "x-scarlet-external-peer";

const asking = new AsyncLocalStorage<{ linked: boolean }>();

/** Whether this was asked for on another of the editor's computers: by that computer, or by a run of a request sent from it. */
export const fromLinkedComputer = () => asking.getStore()?.linked ?? false;

export async function askedFrom<T>(linked: boolean, run: () => Promise<T>): Promise<T> {
  const caller = { linked };
  // What the request leaves running, such as a queue it woke, then works for everyone.
  try { return await asking.run(caller, run); } finally { caller.linked = false; }
}

export const peerFileName = (path: string) => path.split(/[\\/]/).pop() ?? "";

/** A linked editor plays media by id. Keep a display name for its path field (also used to
 * recognize file extensions), without disclosing the host's directories. Never change stored assets. */
export function peerMediaValue(_key: string, value: unknown): unknown {
  if (value && typeof value === "object" && "storage" in value && value.storage === "linked" &&
      "path" in value && typeof value.path === "string") {
    return { ...value, path: peerFileName(value.path) };
  }
  return value;
}

/** Transfer replies go directly to a peer, outside the workspace API. */
export function peerJson(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value, peerMediaValue), { status, headers: { "content-type": "application/json" } });
}
