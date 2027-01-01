import type { ProjectSummary } from "./api.js";

export const computerKinds = ["laptop", "desktop", "all-in-one", "mac-mini", "mac-studio", "mac-pro", "server"] as const;
export type ComputerKind = typeof computerKinds[number];

/** Apple product names also identify many computers linked before Scarlet shared their hardware type. */
export function computerKindFromName(name: string): ComputerKind | undefined {
  if (/\bmac[\s_-]*studio/i.test(name)) return "mac-studio";
  if (/\bmac[\s_-]*mini/i.test(name)) return "mac-mini";
  if (/\b(mac[\s_-]*book|laptop\b|notebook\b)/i.test(name)) return "laptop";
  if (/\bimac/i.test(name)) return "all-in-one";
  if (/\bmac[\s_-]*pro/i.test(name)) return "mac-pro";
  return undefined;
}

export interface DeviceIdentity {
  managedServer?: boolean;
  id: string;
  name: string;
  /** Absent on older peers and when the hardware doesn't identify itself. */
  kind?: ComputerKind;
}

/** Live reachability of a linked computer: online, actively reconnecting, or confirmed offline. */
export type PeerConnectionStatus = "online" | "reconnecting" | "offline";

/** One of the editor's other computers, linked through their Tailscale account. */
export interface LinkedComputer extends DeviceIdentity {
  online: boolean;
  /** Live reachability: online, reconnecting (starting/probing), or offline (confirmed unreachable). */
  status?: PeerConnectionStatus;
  /** When it was last online, while it isn't. */
  lastSeen?: string;
  /** How many projects it had when it last answered. */
  projects?: number;
}

export interface DeviceProjects extends DeviceIdentity {
  online: boolean;
  status?: PeerConnectionStatus;
  projects: ProjectSummary[];
}

export const sharedLibraryKinds = ["style", "skill", "transition", "lut"] as const;
export type SharedLibraryKind = typeof sharedLibraryKinds[number];

/** Live sync state between this computer and a linked computer (or across all linked computers). */
export type LibrarySyncState = "synced" | "syncing" | "out_of_sync" | "offline";

const syncRank: Record<LibrarySyncState, number> = {
  synced: 0,
  offline: 1,
  syncing: 2,
  out_of_sync: 3,
};

/** A pending change or a sync in progress takes precedence over an idle offline computer. */
export function worstLibrarySyncState(states: readonly LibrarySyncState[]): LibrarySyncState {
  let worst: LibrarySyncState = "synced";
  for (const state of states) if (syncRank[state] > syncRank[worst]) worst = state;
  return worst;
}

export interface PeerLibrarySync {
  id: string;
  name: string;
  state: LibrarySyncState;
  kinds: Record<SharedLibraryKind, LibrarySyncState>;
  /** Item ids of each kind not yet confirmed matching on this peer (empty when synced). */
  pending: Record<SharedLibraryKind, string[]>;
  /** When this computer last verified this peer's shared library index. */
  lastSyncedAt?: string;
  /** Last sync error for this peer, if any. */
  error?: string;
}

/** Confirmed against the saved Task models choices on each computer on the same account. */
export interface TaskModelSyncView {
  revision: string;
  peers: { id: string; name: string; state: LibrarySyncState | "unsupported" }[];
}

export interface LibrarySyncView {
  taskModelSync?: TaskModelSyncView;
  state: LibrarySyncState;
  kinds: Record<SharedLibraryKind, LibrarySyncState>;
  syncing: boolean;
  peers: PeerLibrarySync[];
}

/** A tagged or differently owned node, identified by Tailscale before Scarlet exchanges any data. */
export interface TailnetPeer {
  id: string;
  name: string;
  approved: boolean;
  online: boolean;
}

export interface LinkedDevicesView {
  /**
   * unavailable: this build can't link computers. off: not signed in. signingIn: waiting for the editor to finish
   * signing in in the browser. starting: signed in, connecting. on: linked.
   */
  state: "unavailable" | "off" | "signingIn" | "starting" | "on";
  /** The Tailscale account this computer is signed in to. */
  account?: string;
  /** While linked: this computer holds off sleeping by itself so the others can reach it while it is locked or idle. */
  stayAwake?: boolean;
  /** The sign-in page to open while signing in. */
  authURL?: string;
  error?: string;
  device: DeviceIdentity;
  peers: LinkedComputer[];
  /** While this computer's own link is down: it also knows computers the editor approved, which can't be listed until it is back. */
  unlistedPeers?: boolean;
  /** Shown only in local Connections. These IDs are stable node IDs, not Scarlet library IDs. */
  tailnetPeers?: TailnetPeer[];
  tailnetNodeId?: string;
  /** Live sync status for shared library items (styles, skills, custom transitions, and LUTs). */
  librarySync?: LibrarySyncView;
}

/**
 * A build the updater has under way. `done` and `step` are shares of the whole build: what finished before the current
 * part began, and that part's own share, expected to take `stepSeconds` from `stepStarted` (seconds since 1970).
 */
export interface UpdateBuild { revision: string; done: number; step: number; stepStarted: number; stepSeconds: number }

/**
 * How far along a build is, in whole percent. The updater says where its current part starts, how much of the build it
 * is and how long it took last time; the figure moves through that part at that pace. A part that runs longer than
 * last time waits at its end, and the figure never reads 100 before the updater says the build is verified.
 */
export function buildPercent(build: UpdateBuild, nowMs: number): number {
  const within = build.stepSeconds > 0 ? Math.min(1, Math.max(0, (nowMs / 1000 - build.stepStarted) / build.stepSeconds)) : 1;
  return Math.max(0, Math.min(99, Math.floor((build.done + build.step * within) * 100)));
}

/**
 * Scarlet's own update on one computer, as its desktop app tells its engine every few seconds: the version (or, for a
 * build from source, the revision) running there and the one that installs when it restarts.
 */
export interface AppUpdateState {
  /** The version running there. */
  version: string;
  /** The app version when a source build identifies itself by revision. */
  appVersion?: string;
  /** What installs when it restarts, once it is downloaded and verified (or built). */
  ready?: string;
  /** A release version rather than a build's revision. */
  release: boolean;
  /** Live preparation progress, from 0 to 99 until verification finishes. */
  preparingPercent?: number;
  /** Last manual check on this computer, independent of whether an update is ready to install. */
  check?: "checking" | "current" | "available" | "failed" | "unsupported";
  /** Why it can't restart into the update by itself, when it can't (Ubuntu asks for a password there). */
  blocked?: string;
  /** Why the last restart asked of it from another computer didn't install. */
  error?: string;
}

/** A linked computer, including when it has nothing to install. Only its installed identity is cached. */
export interface ComputerUpdate extends DeviceIdentity {
  version?: string;
  appVersion?: string;
  /** Without a live report any version shown is the last one seen. */
  unavailable?: "offline" | "reconnecting" | "unreported";
  ready?: string;
  release: boolean;
  blocked?: string;
  error?: string;
  check?: AppUpdateState["check"];
  preparingPercent?: number;
  /** Asked from here to restart into it, and not back on the new version yet. */
  restarting?: boolean;
}

/** Model provider CLIs that Scarlet desktop can check and update in place. */
export const UPDATABLE_PROVIDERS = ["claude", "codex", "gemini"] as const;
export type UpdatableProvider = (typeof UPDATABLE_PROVIDERS)[number];
export type ProviderUpdateOutcome = "updated" | "current" | "not_installed" | "failed";

/** One provider CLI's update state on a desktop computer, reported alongside `AppUpdateState`. */
export interface ProviderUpdateState {
  installed: boolean;
  version?: string;
  /** Newer published version that this computer's Scarlet can install in place. */
  latestVersion?: string;
  /** Whether Scarlet knows how to update this installed copy in place. */
  updatable: boolean;
  /** True while this computer is currently updating this provider. */
  updating?: boolean;
  /** Identifier of the active or most recently completed remote update request. */
  requestId?: string;
  /** Outcome once `requestId` finishes. */
  outcome?: ProviderUpdateOutcome;
  /** Plain-language reason when `outcome === "failed"`. */
  error?: string;
}

/** A same-account linked computer's live provider update status. */
export interface ComputerProviderUpdates extends DeviceIdentity {
  unavailable?: "offline" | "reconnecting" | "unsupported" | "unreported";
  managedServer?: boolean;
  providers: Partial<Record<UpdatableProvider, ProviderUpdateState>>;
}

/** Per-computer response when asking linked computers to update a provider CLI. */
export interface ProviderUpdateStartResult {
  id: string;
  name: string;
  status: "started" | "offline" | "unsupported" | "failed";
  requestId?: string;
  error?: string;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const DIGITS = /^\d+$/;

function parseSemver(value: string) {
  const match = SEMVER.exec(value);
  if (!match) return null;
  const core = [match[1]!, match[2]!, match[3]!];
  if (core.some(part => part.length > 1 && part.startsWith("0"))) return null;
  const prerelease = match[4] ? match[4].split(".") : [];
  if (prerelease.some(part => !part || (DIGITS.test(part) && part.length > 1 && part.startsWith("0")))) return null;
  return { major: Number(core[0]), minor: Number(core[1]), patch: Number(core[2]), prerelease };
}

/** Compare two strict semver strings, or return null if either cannot be parsed. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;
  for (const [l, r] of [[left.major, right.major], [left.minor, right.minor], [left.patch, right.patch]] as const) {
    if (l !== r) return l < r ? -1 : 1;
  }
  if (!left.prerelease.length && !right.prerelease.length) return 0;
  if (!left.prerelease.length) return 1;
  if (!right.prerelease.length) return -1;
  const len = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < len; i++) {
    const l = left.prerelease[i];
    const r = right.prerelease[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    const lNum = DIGITS.test(l);
    const rNum = DIGITS.test(r);
    if (lNum && rNum) return Number(l) < Number(r) ? -1 : 1;
    if (lNum !== rNum) return lNum ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}

/** Whether `installed` is at least `target`. Unparseable versions match only when identical. */
export function isVersionAtLeast(installed: string, target: string): boolean {
  if (installed === target) return true;
  const cmp = compareVersions(installed, target);
  return cmp !== null && cmp >= 0;
}

/** Highest version in a non-empty list, falling back to the first entry when unparseable. */
export function highestVersion(versions: readonly string[]): string | undefined {
  let best = versions[0];
  for (let i = 1; i < versions.length; i++) {
    const candidate = versions[i]!;
    if (!best) {
      best = candidate;
      continue;
    }
    const cmp = compareVersions(candidate, best);
    if (cmp !== null && cmp > 0) best = candidate;
  }
  return best;
}

/** What step the active file in a FileSend is on while sending. */
export type FileSendPhase = "connecting" | "checking" | "sending" | "finishing" | "downloading" | "stalled";

/** How this computer is currently reaching the destination computer over the link. */
export type FileSendRoute = "local" | "direct" | "relay";

/** One file or link inside a FileSend batch, in order. */
export interface FileSendItem {
  name: string;
  size: number;
  sent: number;
  state: "queued" | "sending" | "finishing" | "downloading" | "paused" | "waiting" | "done" | "failed";
  /** True when this file was already on the destination computer and reused locally without uploading. */
  reused?: boolean;
  error?: string;
}

/** A transfer between linked computers. It leaves the list once all its files have arrived. */
export interface FileSend {
  id: string;
  /** Set when the destination computer requested videos from another computer instead of this computer sending them. */
  source?: string;
  /** Set when another linked computer (destination) is receiving directly from source, not this computer. */
  remote?: boolean;
  projectId: string;
  destination: string;
  /** Waiting: the other computer can't be reached, and it carries on by itself once it can. */
  state: "sending" | "paused" | "waiting" | "failed";
  /** What the active file is doing while `state === "sending"`. */
  phase?: FileSendPhase;
  /** The file on its way now, its place among them all, and how many those are. */
  name: string;
  file: number;
  files: number;
  sent: number;
  total: number;
  /** Bytes a second, once there is a figure. */
  rate?: number;
  /** How this computer is currently connected to the destination computer, when known. */
  route?: FileSendRoute;
  /** DERP relay region code (e.g. "sfo") when `route === "relay"`. */
  relay?: string;
  /** Every file in this send, in order, with its own progress and state. */
  items?: FileSendItem[];
  /** Number of files in this batch reused directly on the destination without uploading. */
  reusedFiles?: number;
  /** Total bytes saved by reusing files already present on the destination. */
  reusedBytes?: number;
  /** Automatic retries on the current file after a dropped connection. */
  retries?: number;
  error?: string;
}

/** Files on their way into a project from another computer, as the computer that holds the project knows them. */
export interface FilesOnTheWay {
  /** When the editor chose them, by the clock of the computer that holds the project. */
  since: string;
  sent: number;
  total: number;
}

export type ProjectMovePhase = "preparing" | "checking" | "copying" | "finishing";

export interface ProjectMove {
  id: string;
  projectId: string;
  destination: string;
  state: "copying" | "finishing" | "done" | "failed" | "cancelled";
  /** Sub-step while `state === "copying"`. */
  phase?: ProjectMovePhase;
  copied: number;
  total: number;
  /** Number of files reused directly from the destination computer without transferring. */
  reusedFiles?: number;
  /** Total bytes saved by reusing files already present on the destination. */
  reusedBytes?: number;
  error?: string;
}

/** Both install paths run the same release's installer. The user supplies only the SSH destination. */
export function serverInstallCommand(version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Scarlet Server needs a stable release.");
  return `curl -fsSL https://raw.githubusercontent.com/Forward-Future/scarlet/v${version}/scripts/scarlet-server.py | python3 - install`;
}
