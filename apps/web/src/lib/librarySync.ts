import { createContext } from "react";
import {
  sharedLibraryKinds,
  worstLibrarySyncState,
  type LibrarySyncState,
  type LinkedDevicesView,
  type PeerLibrarySync,
  type SharedLibraryKind,
  type TaskModelSyncView,
} from "@scarlet/shared";

export interface SyncQuery {
  devices: LinkedDevicesView | null;
  /** Which shared library kind(s) this view covers (defaults to all four). */
  kinds?: readonly SharedLibraryKind[];
  /** Specific style, skill, transition, or LUT id when inspecting one item. */
  itemId?: string;
  /** Specific linked computer id (for example, the host of a remote project). */
  peerId?: string;
  /** True when the open view belongs to another computer, so hover text refers to "this computer". */
  remoteHost?: boolean;
  /** Optional custom label when healthy (defaults to "Synced"). */
  syncedLabel?: string;
  /** Optional prefix for the hover explanation (for example, "Custom and edited skills"). */
  subject?: string;
  /** Optional suffix added to hover text when the row itself is clickable. */
  clickHint?: string;
}

export interface SyncDisplay {
  state: LibrarySyncState;
  tone: "neutral" | "busy" | "warn";
  label: string;
  title: string;
}

function peerKindState(peer: PeerLibrarySync, kind: SharedLibraryKind, itemId?: string): LibrarySyncState {
  const kindState = peer.kinds[kind];
  if (!itemId) return kindState;
  const pending = peer.pending[kind] ?? [];
  if (peer.state === "offline" || kindState === "offline") {
    return pending.includes(itemId) ? "out_of_sync" : "offline";
  }
  if (kindState === "synced") return "synced";
  if (pending.length > 0) {
    if (pending.includes(itemId)) return kindState;
    return peer.error ? "out_of_sync" : "synced";
  }
  return kindState;
}

function peerListNames(peers: readonly { name: string }[]): string {
  if (peers.length === 1) return peers[0]!.name;
  if (peers.length === 2) return `${peers[0]!.name} and ${peers[1]!.name}`;
  return `${peers.slice(0, -1).map(p => p.name).join(", ")}, and ${peers.at(-1)!.name}`;
}

/**
 * Derive the quiet monochrome sync label and hover explanation from the engine's live `librarySync`
 * snapshot. Returns null on single-computer setups (or before real sync data exists) so we never
 * add chrome without linked computers or claim synced without verification.
 */
export function describeLibrarySync(query: SyncQuery): SyncDisplay | null {
  const { devices, itemId, peerId, remoteHost, syncedLabel, subject, clickHint } = query;
  if (!devices || devices.state === "unavailable" || devices.state === "off") return null;
  if (!devices.peers.length || !devices.librarySync?.peers.length) return null;

  const kinds = query.kinds?.length ? query.kinds : sharedLibraryKinds;
  const peers = peerId
    ? devices.librarySync.peers.filter(p => p.id === peerId)
    : devices.librarySync.peers;
  if (!peers.length) return null;

  const evaluated = peers.map(peer => {
    const state = worstLibrarySyncState(kinds.map(kind => peerKindState(peer, kind, itemId)));
    const livePeer = devices.peers.find(p => p.id === peer.id);
    return { peer, state, online: livePeer ? livePeer.online : peer.state !== "offline" };
  });

  const state = worstLibrarySyncState(evaluated.map(e => e.state));
  const withHint = (text: string) => (clickHint ? `${text} — ${clickHint}` : text);
  const lead = (verb: string) => (subject ? `${subject} ${verb}` : verb.charAt(0).toUpperCase() + verb.slice(1));

  if (state === "synced") {
    const names = peerListNames(evaluated.map(e => e.peer));
    const detail = remoteHost
      ? (subject ? `${subject} match this computer` : "Same version as on this computer")
      : lead(`synced with ${names}`);
    return {
      state,
      tone: "neutral",
      label: syncedLabel ?? "Synced",
      title: withHint(detail),
    };
  }

  if (state === "syncing") {
    const syncingPeers = evaluated.filter(e => e.state === "syncing");
    const names = peerListNames((syncingPeers.length ? syncingPeers : evaluated).map(e => e.peer));
    const detail = remoteHost
      ? "Syncing with this computer…"
      : `Syncing with ${names}…`;
    return {
      state,
      tone: "busy",
      label: "Syncing…",
      title: withHint(detail),
    };
  }

  if (state === "offline") {
    const offlinePeers = evaluated.filter(e => e.state === "offline");
    const names = peerListNames(offlinePeers.map(e => e.peer));
    const verb = offlinePeers.length === 1 ? "is" : "are";
    const label = offlinePeers.length === evaluated.length
      ? "Offline"
      : `${offlinePeers.length} offline`;
    const detail = `${names} ${verb} offline — changes sync when back online`;
    return {
      state,
      tone: "neutral",
      label,
      title: withHint(detail),
    };
  }

  // out_of_sync
  const behind = evaluated.filter(e => e.state === "out_of_sync");
  const offlineBehind = behind.filter(e => !e.online);
  const firstError = behind.find(e => e.peer.error)?.peer.error;
  let detail: string;
  if (offlineBehind.length === behind.length && offlineBehind.length > 0) {
    const names = peerListNames(offlineBehind.map(e => e.peer));
    const verb = offlineBehind.length === 1 ? "is" : "are";
    detail = `${names} ${verb} offline — changes will sync when back online`;
  } else if (firstError) {
    const names = peerListNames(behind.map(e => e.peer));
    detail = `Couldn’t sync with ${names}: ${firstError}`;
  } else {
    const names = peerListNames(behind.map(e => e.peer));
    detail = remoteHost
      ? "Different version than on this computer — waiting to sync"
      : `Waiting for ${names} to catch up`;
  }
  return {
    state,
    tone: "warn",
    label: "Out of sync",
    title: withHint(detail),
  };
}

export const SkillSyncContext = createContext<LinkedDevicesView | null>(null);

/** Warnings without a local row (including deleted skills) stay with the list. */
export function skillSyncWarnings(devices: LinkedDevicesView | null, skills: ReadonlyMap<string, string>) {
  const rows = new Map<string, string[]>();
  const general: string[] = [];
  if (devices?.peers.length && devices.state !== "off" && devices.state !== "unavailable") {
    for (const peer of devices.librarySync?.peers ?? []) {
      if (peer.kinds.skill !== "out_of_sync") continue;
      const offline = devices.peers.find(p => p.id === peer.id)?.online === false;
      const reason = offline ? `${peer.name} is offline. Sync will resume when it reconnects.`
        : peer.error ? `Couldn’t sync with ${peer.name}. ${peer.error}`
        : `Waiting for ${peer.name} to confirm the same version.`;
      const ids = peer.pending.skill;
      if (!ids.length || ids.some(id => !skills.has(id))) general.push(reason);
      for (const id of ids) {
        if (skills.has(id)) rows.set(id, [...(rows.get(id) ?? []), reason]);
      }
    }
  }
  return { rows, general };
}

/** A saved choice may reach the card before the corresponding device status. Confirm only the visible choices. */
export function describeModelSync(sync: TaskModelSyncView | undefined, revision: string | undefined, failed: boolean): SyncDisplay | null {
  if (!sync?.peers.length) return null;
  const { peers } = sync;
  const unsupported = peers.filter(p => p.state === "unsupported");
  const behind = peers.filter(p => p.state === "out_of_sync");
  const offline = peers.filter(p => p.state === "offline");
  if (failed) return {
    state: "out_of_sync", tone: "warn", label: "Couldn’t check sync", title: "Couldn’t check task models on linked computers.",
  };
  if (unsupported.length) return {
    state: "out_of_sync", tone: "warn", label: "Update Scarlet to sync",
    title: `Update Scarlet on ${peerListNames(unsupported)} to sync task models.`,
  };
  if (behind.length) return {
    state: "out_of_sync", tone: "warn", label: "Task models out of sync",
    title: `Couldn’t sync with ${peerListNames(behind)}. Scarlet will try again.`,
  };
  if (offline.length) return {
    state: "offline", tone: "neutral", label: `${offline.length} offline · Syncs on reconnect`,
    title: `Changes will sync when ${peerListNames(offline)} ${offline.length === 1 ? "is" : "are"} back online.`,
  };
  if (revision !== sync.revision || peers.some(p => p.state === "syncing")) return {
    state: "syncing", tone: "busy", label: "Syncing with linked computers…", title: `Syncing task models with ${peerListNames(peers)}…`,
  };
  return {
    state: "synced", tone: "neutral", label: "Synced with linked computers", title: `Task models match ${peerListNames(peers)}. Sign-ins stay on each computer.`,
  };
}
