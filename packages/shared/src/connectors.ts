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
  transcoded?: boolean;
  id: string;
  name: string;
  size: number;
  received: number;
  state: "queued" | "downloading" | "paused" | "failed";
  error?: string;
}

export type ConnectorAction = "pause" | "resume" | "cancel";

/** Only metadata from the editor's current selection. The download URLs stay inside the engine. */
export interface GooglePhotosItem {
  id: string;
  name: string;
  createdAt?: string;
  kind: "image" | "video";
  width?: number;
  height?: number;
  ready: boolean;
  alreadyImported: boolean;
}

export interface GooglePhotosSession {
  sessionId: string;
  pickerUri: string;
  pollAfterMs: number;
  /** Reopening the project should resume its selection without opening another browser tab. */
  resumed?: boolean;
}

export type GooglePhotosSelection =
  | { pending: true; pollAfterMs: number }
  | { pending: false; files: GooglePhotosItem[] };

/** Standalone clients can wait for the editor's decision, but cannot read the selection or confirm it. */
export interface GooglePhotosResult {
  state: "waiting" | "importing" | "done" | "cancelled" | "failed";
  mediaIds: string[];
  error?: string;
}

/** Google doesn't promise a path for its picker link and has used more than one, so only the site is checked. */
export function isGooglePhotosPickerUrl(url: URL) {
  return url.origin === "https://photos.google.com" && !url.username && !url.password;
}
