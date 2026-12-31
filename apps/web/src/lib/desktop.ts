/**
 * Desktop bridge. When the UI runs inside the Scarlet desktop app (Tauri 2)
 * this module talks to the Rust side: where the API lives (the bundled engine on
 * a random loopback port), the engine/agent-host status, and
 * a few native helpers. The renderer checks this bridge before loading the editor.
 */
import type { AgentAvailability, ExtraProvider, HandoffFile, SignInFailure, UpdateBuild } from "@scarlet/shared";
import type { ChatModel as AgentPick } from "@scarlet/timeline";
import { Channel, invoke as nativeInvoke } from "@tauri-apps/api/core";
import { appLog, errorName, withoutAddresses } from "./appLog";

export function isDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export interface EngineStatus {
  url: string | null;
  token?: string;
  state: "starting" | "ready" | "error" | "stopped";
  error: string | null;
  dataDir: string;
  logDir: string;
  engine: string | null;
  engineKind: string | null;
  engineVersion?: string | null;
  pid: number | null;
  restarts: number;
  version: string;
}

export interface HostStatus {
  hostId: string | null;
  agents: AgentAvailability[];
  running: string[];
  /** Adjustable limits currently reached by each assistant across this computer’s projects. */
  requestLimitsReached?: Record<string, number>;
  connected: boolean;
  name: string | null;
  error: string | null;
  mcpCommand: string | null;
  configured: boolean;
}

export type DesktopPlatform = "macos" | "windows" | "linux";

export interface ProviderSettingsView {
  opencode: { disabled: boolean };
  ollama: { url: string | null; disabled: boolean };
  lmstudio: { url: string | null; disabled: boolean };
  openrouter: { hasKey: boolean; keyFromEnv: boolean; disabled: boolean };
  /** Its address (saved, else SCARLET_CUSTOM_URL) and whether it has a key; never the key. */
  custom: { url: string | null; urlFromEnv: boolean; hasKey: boolean; keyFromEnv: boolean; disabled: boolean; problem?: string };
}

export type ProviderSettingsChange =
  | { provider: "opencode"; disabled: boolean }
  | { provider: ExtraProvider; url?: string | null; apiKey?: string | null; disabled?: boolean | null };

export type UpdateSource = "local" | "release";

export type { AgentPick };

/** Keyboard shortcuts and timeline scrolling as they are saved. `stores/shortcuts.ts` reads what it knows from them. */
export interface SavedShortcuts {
  preset: string;
  overrides: Record<string, string | null>;
  stepBackMs?: number;
  wheelZoom?: string;
  wheelPan?: string;
  customPresets?: { id: string; name: string; bindings: Record<string, string | null>; stepBackMs?: number; wheelZoom?: string; wheelPan?: string }[];
}

/** How many requests each assistant runs at the same time, its default and the most it may be set to. */
export interface RequestsAtOnce {
  value: number;
  default: number;
  max: number;
}

export interface DesktopInfo {
  updates?: UpdateSource | null;
  customOpenaiModels?: string[];
  customClaudeModels?: string[];
  customGeminiModels?: string[];
  editorModel?: AgentPick | null;
  shortcuts?: SavedShortcuts | null;
  version: string;
  platform: string;
  arch: string;
  dataDir: string;
  defaultDataDir?: string;
  customDataDir?: boolean;
  logDir: string;
}

/** One-click CLI sign-in progress (`agent-login://status`). */
export interface AgentLoginStatus {
  agent: string;
  state: "waiting" | "done" | "failed" | "cancelled";
  /** Sign-in page, in case the browser didn't open on its own. */
  url?: string;
  /** The CLI accepts a pasted authorization code (Claude's manual fallback or Gemini's OAuth code). */
  acceptsCode: boolean;
  failureReason?: SignInFailure["failureReason"];
  message?: string;
}

type Unlisten = () => void;

/** The same failure of the same command is one line a minute: a status asked for every few seconds can fail all day. */
const REPEAT_MS = 60_000;
const failures = new Map<string, { reason: string; at: number }>();

/**
 * Why a command failed, as the desktop said it, without anything the window passed in (a path, a link, a pasted
 * code) and without any address: those can hold the editor's own words or a sign-in.
 */
function failureReason(error: unknown, args?: Record<string, unknown>) {
  let reason = String(error);
  for (const value of Object.values(args ?? {})) if (typeof value === "string" && value) reason = reason.split(value).join("…");
  return withoutAddresses(reason).slice(0, 200);
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  try {
    const result = await nativeInvoke<T>(cmd, args);
    failures.delete(cmd);
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    // Most callers show a failed command as nothing happening. The log's own command can't report itself.
    if (cmd !== "desktop_log") {
      const reason = failureReason(error, args), now = Date.now(), last = failures.get(cmd);
      if (last?.reason !== reason || now - last.at >= REPEAT_MS) {
        failures.set(cmd, { reason, at: now });
        appLog("error", "desktop", { cmd, error: reason }, { level: "warn" });
      }
    }
    throw error;
  }
}

/** Listener registration bypasses invoke, but failures still need a record when callers fall back to polling. */
async function registerListener(event: string, register: () => Promise<Unlisten>) {
  try {
    return await register();
  } catch (error) {
    appLog("error", "desktop-listen", { event, name: errorName(error), error: failureReason(error) }, { level: "warn" });
    throw error;
  }
}

/** Hear each of the desktop's `event`s. `name` is the listener as the log records it. */
function listenFor<T>(name: string, event: string, cb: (payload: T) => void) {
  return registerListener(name, async () => {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<T>(event, e => cb(e.payload));
  });
}

/** What a problem report says and whether Scarlet should attach diagnostics. */
export interface ProblemReportWords {
  includeLogs: boolean;
  description: string;
  /** The error on screen the report is about. */
  about?: string;
  /** The page, as the log names it. */
  page?: string;
  /** The newest errors the window showed. */
  onScreen?: string[];
}

export interface StorageSize {
  bytes: number;
  files: number;
  estimated: boolean;
  sharedBytes?: number;
  segmentBytes?: number;
  renderBytes?: number;
  proxyBytes?: number;
  graphicBytes?: number;
}
export interface DeveloperStorage extends StorageSize { kind: "cargo" | "scratch"; path: string }
export interface LibraryTargetInfo {
  kind: "empty" | "existing_library" | "same";
  targetPath: string;
  libraryBytes: number;
  targetFreeBytes: number;
  enoughSpace: boolean;
}

export type { UpdateBuild } from "@scarlet/shared";
export interface UpdateStatus { ready: string | null; building: UpdateBuild | null; source?: UpdateSource | null }

export interface FfmpegStatus {
  installed: boolean;
  canInstall: boolean;
  incompatible?: boolean;
  /** What the copy in use can't do and the one Scarlet installs can. */
  lacks?: Array<"text" | "photos">;
}

export interface ExportCopyProgress { bytes: number; total?: number }

export const desktop = {
  async setInterfaceZoom(factor: number) {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    await getCurrentWebview().setZoom(factor);
  },
  async onDropFiles(cb: (event: import("@tauri-apps/api/webview").DragDropEvent) => void): Promise<Unlisten> {
    return registerListener("file-drop", async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      return getCurrentWindow().onDragDropEvent(event => cb(event.payload));
    });
  },
  measureProjectStorage: (projects: Pick<import("@scarlet/shared").StorageProject, "id" | "deletedAt" | "segments" | "renders" | "proxies" | "unusedGraphics">[]) =>
    invoke<Record<string, StorageSize>>("measure_project_storage", { projects }),
  inspectLibraryTarget: (folder: string) => invoke<LibraryTargetInfo>("inspect_library_target", { folder }),
  changeLibraryLocation: (target: string, mode: "move" | "switch" | "reset") => invoke<string>("change_library_location", { target, mode }),
  developerStorage: () => invoke<DeveloperStorage[]>("developer_storage"),
  engineStatus: () => invoke<EngineStatus>("engine_status"),
  hostStatus: () => invoke<HostStatus>("host_status"),
  hostRefreshAgents: () => invoke<HostStatus>("host_refresh_agents"),
  hostRefreshQuota: (force = false) => invoke<HostStatus>("host_refresh_quota", { force }),
  /** How Ollama, LM Studio, OpenRouter and a custom endpoint are set up on this computer. No key itself ever comes back. */
  providerSettings: () => invoke<ProviderSettingsView>("provider_settings"),
  /** Save one provider's address, key or switch (left out: unchanged; null or "": cleared), then look for models again. */
  saveProviderSettings: (change: ProviderSettingsChange) => invoke<HostStatus>("save_provider_settings", { ...change }),
  agentInstall: (agent: "claude" | "codex" | "gemini") => invoke<"installed" | "needsNode">("agent_install", { agent }),
  /** Update the installed CLI the way it was installed. Resolves to the version it is at afterwards. */
  agentUpdate: (agent: "claude" | "codex" | "gemini") => invoke<string | null>("agent_update", { agent }),
  ffmpegStatus: () => invoke<FfmpegStatus>("ffmpeg_status"),
  ffmpegInstall: () => invoke<FfmpegStatus>("ffmpeg_install"),
  agentLoginStart: (agent: string) => invoke<AgentLoginStatus>("agent_login_start", { agent }),
  agentLoginCode: (agent: string, code: string) => invoke<void>("agent_login_code", { agent, code }),
  agentLoginCancel: (agent: string) => invoke<void>("agent_login_cancel", { agent }),
  agentLoginStatus: (agent: string) => invoke<AgentLoginStatus | null>("agent_login_status", { agent }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  openPath: (path: string) => invoke<void>("open_path", { path }),
  async alertExportInterrupted() {
    if (!isDesktop() || document.hasFocus()) return;
    const { getCurrentWindow, UserAttentionType } = await import("@tauri-apps/api/window");
    await getCurrentWindow().requestUserAttention(UserAttentionType.Informational);
  },
  /** Native Save dialog. The ticket lets the app write only the file the user picked. `freeBytes`: the room on its drive, when it can say. Null when cancelled. */
  chooseVideoExport: (fileName: string) => invoke<{ ticket: number; path: string; freeBytes?: number } | null>("choose_video_export", { fileName }),
  /** Remember a chosen destination across a restart, until the export is saved or discarded. */
  keepVideoExport: (ticket: number) => invoke<void>("keep_video_export", { ticket }),
  discardVideoExport: (ticket: number) => invoke<void>("discard_video_export", { ticket }),
  finishVideoExport: (ticket: number, url: string) => invoke<string>("finish_video_export", { ticket, url }),
  /** Get file uses its own short-lived Save dialog ticket. Discarding it interrupts even a stalled read. */
  async getVideoExport(ticket: number, url: string, onProgress: (progress: ExportCopyProgress) => void, signal: AbortSignal) {
    signal.throwIfAborted();
    const progress = new Channel<ExportCopyProgress>(value => { if (!signal.aborted) onProgress(value); });
    const cancel = () => { void desktop.discardVideoExport(ticket).catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await invoke<string>("get_video_export", { ticket, url, progress }, signal);
    } finally {
      progress.onmessage = () => {};
      signal.removeEventListener("abort", cancel);
    }
  },
  /** Write the folder for finishing the edit in another app at the chosen destination. Returns its path. */
  finishFolderExport: (ticket: number, files: HandoffFile[]) => invoke<string>("finish_folder_export", { ticket, files }),
  /** Write a file whose text the window made (a style guide's file) at the chosen destination. Returns its path. */
  finishTextExport: (ticket: number, text: string) => invoke<string>("finish_text_export", { ticket, text }),
  revealPath: (path: string) => invoke<void>("reveal_path", { path }),
  /** Save the logs and a system report as one .zip the editor picks a place for. Null when cancelled. */
  exportLogs: () => invoke<string | null>("export_logs"),
  /** Send a problem report to the Scarlet team now: the editor's words, the error on screen and optional diagnostics. */
  sendProblemReport: (report: ProblemReportWords) => invoke<{ id: string; reference: string }>("send_problem_report", { report }),
  /** Add the editor's words to a report already sent with one press. */
  sendProblemDetails: (details: { reportId: string; description: string; includeLogs: boolean }) => invoke<void>("send_problem_details", { details }),
  /** Save a problem report that couldn't be sent in Downloads. Returns where it went. */
  saveProblemReport: (report: ProblemReportWords) => invoke<string>("save_problem_report", { report }),
  pickFile: (title: string) => invoke<string | null>("plugin:dialog|open", { options: { title, multiple: false, directory: false } }),
  pickFolders: (title: string) => invoke<string[] | null>("plugin:dialog|open", { options: { title, directory: true, multiple: true } }),
  pickFolder: (title: string) => invoke<string | null>("plugin:dialog|open", { options: { title, directory: true, multiple: false } }),
  installCrisperModel: (directory: string) => invoke<void>("install_crisper_model", { directory }),
  pickFiles: () => invoke<string[]>("pick_files"),
  info: () => invoke<DesktopInfo>("desktop_info"),
  saveEditorModel: (selection: AgentPick) => invoke<void>("save_editor_model", { selection }),
  loadWorkspacePreferences: () => invoke<Record<string, string> | null>("load_workspace_preferences"),
  saveWorkspacePreferences: (preferences: Record<string, string>) => invoke<void>("save_workspace_preferences", { preferences }),
  saveShortcuts: (settings: SavedShortcuts) => invoke<void>("save_shortcuts", { settings }),
  /** Settings → Advanced → Requests at once: how many requests each assistant runs at the same time. */
  requestsAtOnce: () => invoke<RequestsAtOnce>("requests_at_once"),
  /** Saved and applied to the running host at once; runs already going keep going. Returns what was saved. */
  saveRequestsAtOnce: (value: number) => invoke<RequestsAtOnce>("save_requests_at_once", { value }),
  /** A verified build that installs on restart, and the build the updater has under way. */
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  checkForRelease: () => invoke<string | null>("check_for_release"),
  latestUpdateRevision: () => invoke<string>("latest_update_revision"),
  updateChangelog: (revision: string) => invoke<string>("update_changelog", { revision }),
  restartForUpdate: (revision: string) => invoke<void>("restart_for_update", { revision }),
  /** Ask the engine again now whether to hold off idle sleep for the editor's other computers (after the Settings switch). */
  stayAwakeRefresh: () => invoke<void>("stay_awake_refresh").catch(() => undefined),
  log: (message: string | string[], level: "info" | "warn" | "error" | "debug" = "info") => invoke<void>("desktop_log", { level, message }).catch(() => undefined),

  async onEngineStatus(cb: (s: EngineStatus) => void): Promise<Unlisten> {
    return listenFor("engine-status", "engine://status", cb);
  },
  async onAgentLogin(cb: (s: AgentLoginStatus) => void): Promise<Unlisten> {
    return listenFor("agent-login", "agent-login://status", cb);
  },
  async onHostStatus(cb: (s: HostStatus) => void): Promise<Unlisten> {
    return listenFor("host-status", "host://status", cb);
  },
  /** Help → Report a Problem… in the menu bar. */
  async onReportProblem(cb: () => void): Promise<Unlisten> {
    return listenFor("report-problem", "report-problem://open", () => cb());
  },
};

/** Set on window so support/verification can tell the desktop shell is active. */
export function markDesktop(url: string) {
  if (!isDesktop()) return;
  (window as unknown as { __SCARLET_DESKTOP__?: unknown }).__SCARLET_DESKTOP__ = { url, at: new Date().toISOString() };
}
