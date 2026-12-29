import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { ScarletClient } from "@scarlet/shared";

export interface DesktopSession {
  port: number;
  url: string;
  token: string;
}

export class DesktopSessionMissingError extends Error {
  constructor(readonly sessionFile: string, chosen = false) {
    super(`Scarlet desktop is not running (no session file ${chosen ? "in the library folder chosen in Settings" : `at ${sessionFile}`}). Open Scarlet or pass --server URL.`);
    this.name = "DesktopSessionMissingError";
  }
}

const SESSION_FILENAME = "desktop-session.json";
const SENTINEL_BASE_URL = "http://127.0.0.1";

/** The library folder chosen in Settings: `dataDir` in the app's desktop.json, read as the app reads it (`resolve_paths`). */
function chosenDataDir(settings: string): string | undefined {
  try {
    const { dataDir } = JSON.parse(readFileSync(join(settings, "desktop.json"), "utf8").replace(/^\uFEFF/, "")) as { dataDir?: unknown };
    const chosen = typeof dataDir === "string" ? dataDir.trim() : "";
    return isAbsolute(chosen) ? chosen : undefined;
  } catch {
    return undefined;
  }
}

/** Where the library is. `chosen` is a folder picked in Settings, which no message names: a model reads them. */
function findLibrary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): { dataDir: string; chosen?: boolean } {
  if (env.SCARLET_DATA?.trim()) return { dataDir: resolve(env.SCARLET_DATA.trim()) };
  const appSupport = env.SCARLET_APP_SUPPORT?.trim()
    || (platform === "darwin"
      ? join(home, "Library", "Application Support", "com.forwardfuture.scarlet")
      : platform === "win32"
        ? join(env.APPDATA?.trim() || join(home, "AppData", "Roaming"), "com.forwardfuture.scarlet")
        : join(env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"), "com.forwardfuture.scarlet"));
  // Linux keeps an app's settings apart from its data.
  const settings = env.SCARLET_APP_SUPPORT?.trim() || platform === "darwin" || platform === "win32"
    ? appSupport : join(env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), "com.forwardfuture.scarlet");
  const dataDir = chosenDataDir(settings);
  return dataDir ? { dataDir, chosen: true } : { dataDir: join(appSupport, "data") };
}

/** Default data folder where the Scarlet desktop engine stores its library and desktop-session.json. */
export function defaultScarletDataDir(...where: Parameters<typeof findLibrary>): string {
  return findLibrary(...where).dataDir;
}

/** Read and validate Scarlet desktop's private session file (`<dataDir>/desktop-session.json`). */
export function readDesktopSession(dataDir: string, platform: NodeJS.Platform = process.platform, chosen = false): DesktopSession {
  const sessionFile = join(dataDir, SESSION_FILENAME);
  let fd: number;
  try {
    fd = openSync(sessionFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT") throw new DesktopSessionMissingError(sessionFile, chosen);
    // The system's own words name the folder.
    if (chosen) throw new Error(`Could not open Scarlet desktop's session file in the library folder chosen in Settings (${code}). Let this app read that folder or pass --server URL.`);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    const wrongOwner = platform !== "win32" && typeof process.getuid === "function" && st.uid !== process.getuid();
    if (!st.isFile() || !st.size || st.size > 4096 || (platform !== "win32" && ((st.mode & 0o077) || wrongOwner))) {
      throw new Error("Invalid private Scarlet desktop session file.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(fd, "utf8"));
    } catch {
      throw new Error("Invalid Scarlet desktop session file.");
    }
    const record = parsed && typeof parsed === "object" ? parsed as { port?: unknown; token?: unknown } : null;
    if (
      !record
      || typeof record.port !== "number"
      || !Number.isInteger(record.port)
      || record.port < 1
      || record.port > 65535
      || typeof record.token !== "string"
      || !/^sct_[a-f0-9]{64}$/.test(record.token)
    ) {
      throw new Error("Invalid Scarlet desktop session.");
    }
    return { port: record.port, url: `http://127.0.0.1:${record.port}`, token: record.token };
  } finally {
    closeSync(fd);
  }
}

/** Ended by its caller, cancelled or out of the time it was given (`AbortSignal.timeout`), which says nothing of whether Scarlet is there. */
function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

function rewriteLoopbackUrl(input: Parameters<typeof fetch>[0], port: number): string {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const parsed = new URL(raw);
  parsed.protocol = "http:";
  parsed.hostname = "127.0.0.1";
  parsed.port = String(port);
  return parsed.href;
}

function withSessionAuth(init: RequestInit | undefined, token: string): RequestInit {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return { ...init, headers, redirect: init?.redirect ?? "error" };
}

export interface DesktopSessionConnection {
  client: ScarletClient;
  fetch: typeof fetch;
  sessionFile: string;
  current(): DesktopSession | undefined;
  refresh(): DesktopSession;
}

/**
 * Create a ScarletClient that tracks the running Scarlet desktop engine via `desktop-session.json`.
 * If Scarlet restarts on a new loopback port/token while the MCP server stays open, the next call
 * re-reads the session file and reconnects automatically. Without a `dataDir` it looks for the library
 * again then: the editor can move it while the server stays open.
 */
export function createDesktopSessionClient(
  dataDir?: string,
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
): DesktopSessionConnection {
  let active: DesktopSession | undefined;

  const refresh = (): DesktopSession => {
    const library = dataDir ? { dataDir } : findLibrary();
    active = readDesktopSession(library.dataDir, process.platform, library.chosen);
    return active;
  };

  const sessionFetch: typeof fetch = async (input, init) => {
    let session = active ?? refresh();
    const attempt = (target: DesktopSession) =>
      fetchImpl(rewriteLoopbackUrl(input, target.port), withSessionAuth(init, target.token));

    try {
      const response = await attempt(session);
      if (response.status === 401) {
        let next: DesktopSession;
        try {
          next = refresh();
        } catch {
          return response;
        }
        if (next.port !== session.port || next.token !== session.token) {
          session = next;
          return await attempt(next);
        }
      }
      return response;
    } catch (err) {
      if (isAbortError(err)) throw err;
      active = undefined;
      const path = new URL(rewriteLoopbackUrl(input, session.port)).pathname;
      // A dropped response may follow a successful start. Replaying the POST would replace the editor's picker.
      if (path.endsWith("/google-photos/picker") && init?.method === "POST") {
        throw new Error("Lost contact with Scarlet. Check Media for an open Google Photos picker before starting another.");
      }
      // A dropped response can follow a successful paid generation. Reconnecting must never buy a second take.
      if (path.endsWith("/narration/generate")) {
        throw new Error("Lost contact with Scarlet. Check Media and ElevenLabs usage before generating another take.");
      }
      const next = refresh();
      if (next.port !== session.port || next.token !== session.token) {
        try {
          return await attempt(next);
        } catch (retryErr) {
          if (isAbortError(retryErr)) throw retryErr;
          active = undefined;
          throw new Error(`Could not reach Scarlet desktop at ${next.url}. Open Scarlet and try again, or pass --server URL.`);
        }
      }
      active = undefined;
      throw new Error(`Could not reach Scarlet desktop at ${session.url}. Open Scarlet and try again, or pass --server URL.`);
    }
  };

  const client = new ScarletClient({
    baseUrl: SENTINEL_BASE_URL,
    token: () => active?.token,
    fetch: sessionFetch,
  });

  return {
    client,
    fetch: sessionFetch,
    get sessionFile() { return join(dataDir ?? defaultScarletDataDir(), SESSION_FILENAME); },
    current: () => active,
    refresh,
  };
}
