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
