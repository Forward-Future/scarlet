/**
 * Startup offline/network detection and brief reconnection waits for Gemini (`agy acp`).
 *
 * When the computer is briefly offline (for example switching Wi-Fi or waking from sleep) right as
 * `agy` tries to validate or refresh its Google OAuth token, `agy` logs the DNS/network failure in
 * `<gemini_dir>/antigravity-cli/log/` and replies to `session/new` with `-32000: Authentication required`.
 * Inspecting those fresh log files and probing DNS lets Scarlet tell an offline drop apart from a
 * genuine sign-out, wait briefly for the connection to return, and report a plain message if it does not.
 */
import { lookup } from "node:dns/promises";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/** Total time budget to wait for internet recovery when Gemini fails at startup while offline. */
export const OFFLINE_RETRY_BUDGET_MS = 20_000;
/** How often to check whether connectivity has returned while waiting. */
export const OFFLINE_POLL_INTERVAL_MS = 1_500;
/** Short settle pause after DNS comes back so routing and TLS are ready before relaunching `agy`. */
export const OFFLINE_SETTLE_DELAY_MS = 500;
/** Timeout for a single DNS probe. */
const CONNECTIVITY_PROBE_TIMEOUT_MS = 2_000;
/** Maximum retries after the first startup failure (3 total startup attempts within the budget). */
export const MAX_STARTUP_OFFLINE_RETRIES = 2;
/**
 * How long `agy` may take to open a session. The slowest start seen took a little over 15 s. One that hangs, on the
 * keychain or the network, keeps every other Gemini run waiting for its turn.
 */
export const START_LIMIT_MS = 90_000;
/** Google's OAuth token endpoint host that `agy` contacts when refreshing credentials. */
const GEMINI_AUTH_HOST = "oauth2.googleapis.com";
/** Maximum trailing bytes to inspect per `agy` log file. */
const MAX_LOG_READ_BYTES = 64 * 1024;
/** Maximum number of fresh `agy` log files to inspect per failed startup attempt. */
const MAX_LOG_FILES = 3;

export const GEMINI_OFFLINE_ERROR =
  "Couldn’t reach Gemini: check your internet connection, then try again.";
export const GEMINI_NOT_SIGNED_IN_ERROR =
  "Not signed in to Gemini. Sign in to Gemini in Settings, then try again.";
/** The engine tries an edit again by itself when its model couldn’t be reached, and it tells by these words. */
export const GEMINI_SLOW_START_ERROR =
  "Couldn’t reach Gemini: it took too long to start. Try again.";

export interface StartupRetryPolicy {
  budgetMs: number;
  pollIntervalMs: number;
  settleDelayMs: number;
  maxRetries: number;
  /** How long agy may take to open a session. Default `START_LIMIT_MS`. */
  startLimitMs?: number;
  probe: () => Promise<boolean>;
}

export function defaultStartupRetryPolicy(): StartupRetryPolicy {
  return {
    budgetMs: OFFLINE_RETRY_BUDGET_MS,
    pollIntervalMs: OFFLINE_POLL_INTERVAL_MS,
    settleDelayMs: OFFLINE_SETTLE_DELAY_MS,
    maxRetries: MAX_STARTUP_OFFLINE_RETRIES,
    probe: defaultConnectivityProbe,
  };
}

async function defaultConnectivityProbe(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const resolved = await Promise.race([
      lookup(GEMINI_AUTH_HOST).then(() => true, () => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), CONNECTIVITY_PROBE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    return resolved;
  } finally {
    clearTimeout(timer);
  }
}

/** True when an ACP error looks like a sign-in failure rather than a missing session or bad parameter. */
export function isSessionAuthError(code: number | undefined, detail: string): boolean {
  const lower = detail.toLowerCase();
  if (lower.includes("session not found") || lower.includes("not found")) return false;
  return code === -32000 || lower.includes("auth") || lower.includes("not logged in");
}

const NETWORK_NEEDLES = [
  "no such host",
  "enotfound",
  "eai_again",
  "enetunreach",
  "ehostunreach",
  "econnrefused",
  "econnreset",
  "etimedout",
  "network is unreachable",
  "network error",
  "temporary failure in name resolution",
  "failed to connect",
  "could not connect",
  "couldn't connect",
  "couldn’t connect",
  "connection refused",
  "connection reset",
  "connection lost",
  "connection timed out",
  "i/o timeout",
  "tls handshake timeout",
  "dial tcp",
  "offline",
  "internet connection",
];

/** True when `text` directly names a DNS, socket, or offline connectivity error. */
export function isNetworkError(text: string): boolean {
  const lower = text.toLowerCase();
  return NETWORK_NEEDLES.some((needle) => lower.includes(needle));
}

export type LogSnapshot = Map<string, number>;

/** Snapshot existing log sizes in `<geminiDir>/antigravity-cli/log/` right before an attempt starts. */
export async function captureLogSnapshot(geminiDir: string | undefined): Promise<LogSnapshot> {
  const sizes: LogSnapshot = new Map();
  if (!geminiDir) return sizes;
  const logDir = join(geminiDir, "antigravity-cli", "log");
  let entries: string[];
  try {
    entries = await readdir(logDir);
  } catch {
    return sizes;
  }
  await Promise.all(entries.map(async (name) => {
    if (!name.endsWith(".log")) return;
    const full = join(logDir, name);
    try {
      const st = await stat(full);
      if (st.isFile()) sizes.set(full, st.size);
    } catch {
      /* ignore */
    }
  }));
  return sizes;
}

export function logTextShowsAuthNetworkError(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    const lower = line.toLowerCase();
    // Ignore shutdown telemetry errors (`play.googleapis.com`) that aren't part of auth.
    if (lower.includes("play.googleapis.com")) continue;
    if (
      lower.includes("token refresh failed due to network error")
      || lower.includes("token validation failed due to network error")
      || lower.includes("network is unreachable")
      || lower.includes("temporary failure in name resolution")
    ) {
      return true;
    }
    if (
      (lower.includes("oauth2.googleapis.com") || lower.includes("keyringauth") || lower.includes("oauth"))
      && isNetworkError(lower)
    ) {
      return true;
    }
    if (lower.includes("lookup ") && lower.includes("no such host")) {
      return true;
    }
  }
  return false;
}

async function readFromTail(path: string, minOffset: number, maxBytes: number): Promise<string | undefined> {
  let fh;
  try {
    fh = await open(path, "r");
    const st = await fh.stat();
    if (st.size <= minOffset) return undefined;
    const start = Math.max(minOffset, st.size - maxBytes);
    const length = st.size - start;
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => {});
  }
}

export function logTextShowsAuthenticated(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    const lower = line.toLowerCase();
    if (
      lower.includes("oauth: authenticated successfully")
      || lower.includes("chainedauth: authenticated via keyring")
    ) {
      return true;
    }
  }
  return false;
}

async function changedAgyLogTails(
  geminiDir: string | undefined,
  before: LogSnapshot,
): Promise<string[]> {
  if (!geminiDir) return [];
  const logDir = join(geminiDir, "antigravity-cli", "log");
  let entries: string[];
  try {
    entries = await readdir(logDir);
  } catch {
    return [];
  }
  const changed: { mtimeMs: number; path: string; offset: number }[] = [];
  await Promise.all(entries.map(async (name) => {
    if (!name.endsWith(".log")) return;
    const full = join(logDir, name);
    try {
      const st = await stat(full);
      if (!st.isFile()) return;
      const prev = before.get(full);
      if (prev === undefined) {
        changed.push({ mtimeMs: st.mtimeMs, path: full, offset: 0 });
      } else if (st.size > prev) {
        changed.push({ mtimeMs: st.mtimeMs, path: full, offset: prev });
      }
    } catch {
      /* ignore */
    }
  }));
  changed.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const tails: string[] = [];
  for (const item of changed.slice(0, MAX_LOG_FILES)) {
    const tail = await readFromTail(item.path, item.offset, MAX_LOG_READ_BYTES);
    if (tail) tails.push(tail);
  }
  return tails;
}

/**
 * Inspect only new log files or newly appended bytes written inside `<geminiDir>/antigravity-cli/log/`
 * during this attempt. Returns `true` when `agy` logged a network/DNS failure during OAuth token refresh or validation.
 */
export async function agyLogShowsNetworkError(
  geminiDir: string | undefined,
  before: LogSnapshot,
): Promise<boolean> {
  const tails = await changedAgyLogTails(geminiDir, before);
  return tails.some((tail) => logTextShowsAuthNetworkError(tail));
}

/**
 * Inspect only new log files or newly appended bytes written inside `<geminiDir>/antigravity-cli/log/`
 * during this attempt. Returns `true` when `agy` already confirmed a saved keyring/OAuth login before exiting or timing out.
 */
export async function agyLogShowsAuthenticated(
  geminiDir: string | undefined,
  before: LogSnapshot,
): Promise<boolean> {
  const tails = await changedAgyLogTails(geminiDir, before);
  return tails.some((tail) => logTextShowsAuthenticated(tail));
}

export type ProbeOutcome = "online" | "offline" | "cancelled";
export type WaitOutcome = "online" | "offline" | "cancelled";

function sleepCancellable(ms: number, signal?: AbortSignal): Promise<"done" | "cancelled"> {
  if (signal?.aborted) return Promise.resolve("cancelled");
  if (ms <= 0) return Promise.resolve("done");
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve("cancelled");
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve("done");
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Run one connectivity probe, racing against `signal` and an optional `deadlineMs`. */
export async function probeConnectivity(
  policy: StartupRetryPolicy,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<ProbeOutcome> {
  if (signal?.aborted) return "cancelled";
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) return "offline";
  return new Promise<ProbeOutcome>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (outcome: ProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = () => finish("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (deadlineMs !== undefined) {
      const remaining = Math.max(0, deadlineMs - Date.now());
      timer = setTimeout(() => finish("offline"), remaining);
      timer.unref?.();
    }
    policy.probe().then(
      (ok) => finish(ok ? "online" : "offline"),
      () => finish("offline"),
    );
  });
}

async function settle(delayMs: number, deadlineMs: number, signal?: AbortSignal): Promise<WaitOutcome> {
  if (signal?.aborted) return "cancelled";
  const wait = Math.min(delayMs, Math.max(0, deadlineMs - Date.now()));
  if (wait > 0) {
    const slept = await sleepCancellable(wait, signal);
    if (slept === "cancelled") return "cancelled";
  }
  return signal?.aborted ? "cancelled" : "online";
}

/** Wait until connectivity returns, `deadlineMs` expires, or `signal` aborts. */
export async function waitForConnectivity(
  policy: StartupRetryPolicy,
  deadlineMs: number,
  signal: AbortSignal | undefined,
  skipInitialProbe: boolean,
): Promise<WaitOutcome> {
  if (!skipInitialProbe) {
    const first = await probeConnectivity(policy, signal, deadlineMs);
    if (first === "cancelled") return "cancelled";
    if (first === "online") return settle(policy.settleDelayMs, deadlineMs, signal);
  }
  while (true) {
    if (signal?.aborted) return "cancelled";
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) return "offline";
    const slept = await sleepCancellable(Math.min(policy.pollIntervalMs, remaining), signal);
    if (slept === "cancelled") return "cancelled";
    if (Date.now() >= deadlineMs) return "offline";
    const probed = await probeConnectivity(policy, signal, deadlineMs);
    if (probed === "cancelled") return "cancelled";
    if (probed === "online") return settle(policy.settleDelayMs, deadlineMs, signal);
  }
}
