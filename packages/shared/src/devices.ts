import type { ProjectSummary } from "./api.js";

export interface DeviceIdentity {
  id: string;
  name: string;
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
}

export interface ProjectMove {
  id: string;
  projectId: string;
  destination: string;
  state: "copying" | "finishing" | "done" | "failed" | "cancelled";
  copied: number;
  total: number;
  error?: string;
}
