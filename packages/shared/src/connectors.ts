/** Credentials and authorization codes stay on the computer that owns the connector. */
export interface ConnectorStatus {
  configured: boolean;
  connected: boolean;
  connecting: boolean;
  allowLinked: boolean;
  account?: string;
  /** Returned to the local editor for the most recent Google Picker session only. */
  pickedIds?: string[];
  needsReconnect?: boolean;
  error?: string;
}

export interface ConnectorFile {
  id: string;
  name: string;
  size: number;
  resourceKey?: string;
}

export interface ConnectorImport {
  id: string;
  name: string;
  size: number;
  received: number;
  state: "queued" | "downloading" | "paused" | "failed";
  error?: string;
}

export type ConnectorAction = "pause" | "resume" | "cancel";

/** Only the local editor sees the connection. Album snapshots never contain server paths or credentials. */
export interface ImmichConnection {
  sessionId: string;
  origin: string;
  albums: { id: string; name: string; thumbnailId?: string }[];
}

export interface ImmichItem {
  id: string;
  name: string;
  capturedAt: string;
  duration: string;
  durationMs?: number;
  favorite?: boolean;
  width?: number;
  height?: number;
  fps?: number;
  playable?: boolean;
  /** Opaque original identity, valid only within this connection. */
  revision?: string;
  /** Reported by Immich until matched, then the actual byte count on the mount. */
  size?: number;
  status: "ready" | "existing" | "unavailable";
  reason?: string;
}

export interface ImmichReview {
  snapshotId: string;
  videos: ImmichItem[];
  approved: boolean;
  expired?: string[];
  mounts: { id: string; label: string; count: number }[];
}
