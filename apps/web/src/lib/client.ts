import { newRequestId, REQUEST_ID_HEADER, ScarletClient } from "@scarlet/shared";
import { ENGINE_UNREACHABLE, unanswered } from "./requestError";
import type { ScarletApi } from "./api";
import { projectDevice } from "./deviceScope";
import { MockClient } from "./mock/MockClient";
import { isDesktop, markDesktop } from "./desktop";
import { appLog, errorName, logPath, withoutAddresses } from "./appLog";

export { engineUnavailable, errorMessage, UNEXPLAINED } from "./requestError";

export const IS_DESKTOP = isDesktop();
export const IS_MOCK = import.meta.env.DEV && import.meta.env.MODE === "desktop-demo" && IS_DESKTOP;
export let serverUrl = window.location.origin;

let mockInstance: MockClient | null = null;
export function mockClient(): MockClient | null {
  return mockInstance;
}

/** A read this slow held something on screen back. */
const SLOW_CALL_MS = 1000;

type RequestLog = { method: string; path: string; request: string; started: number; signal?: AbortSignal | null };
const responseRequests = new WeakMap<Response, RequestLog>();
const elapsed = (started: number) => Math.round(performance.now() - started);

/** Record failures in body consumers, which run after fetch has returned the headers. */
export async function readLoggedBody<T>(response: Response, read: () => Promise<T>): Promise<T> {
  const trace = responseRequests.get(response);
  const fields = trace && {
    method: trace.method, path: trace.path, request: trace.request, status: response.status,
  };
  let body: T;
  try {
    body = await read();
  } catch (error) {
    if (trace) {
      const name = errorName(error);
      const stopped = trace.signal?.aborted || name === "AbortError";
      appLog("api", stopped ? "stopped" : "body-failed", { ...fields, ms: elapsed(trace.started), phase: "body", name }, { level: stopped ? "info" : "warn" });
    }
    throw error;
  }
  if (trace && !response.ok) {
    let json: unknown = body;
    if (typeof body === "string" && body.length <= 65536) {
      try { json = JSON.parse(body); } catch { /* The HTTP status is already logged. */ }
    }
    const code = (json as { error?: { code?: unknown } } | null)?.error?.code;
    if (typeof code === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(code)) {
      appLog("api", "error-code", { ...fields, ms: elapsed(trace.started), code }, { level: "warn" });
    }
  }
  return body;
}

/** Writes the engine makes in the course of playback or voice warm-up, logged like reads: only when slow or failed. */
const ROUTINE_WRITE = /\/(?:renders(?:\/priority)?|speech\/warm|prepare-playback|cut-playback-file)(\?|$)/;

/** Changes, failures and slow reads, with an ID the engine can log alongside the same request. */
export const loggedFetch: typeof fetch = async (input, init) => {
  const original = input instanceof Request ? input : undefined;
  const method = (init?.method ?? original?.method ?? "GET").toUpperCase();
  const path = logPath(original?.url ?? String(input));
  const request = newRequestId();
  const started = performance.now();
  const signal = init?.signal ?? original?.signal;
  const headers = new Headers(init?.headers ?? original?.headers);
  headers.set(REQUEST_ID_HEADER, request);
  const fields = { method, path, request };
  const routine = method === "GET" || method === "HEAD" || ROUTINE_WRITE.test(path);
  let response: Response;
  try {
    response = await fetch(input, { ...init, headers });
  } catch (error) {
    const name = errorName(error);
    const stopped = signal?.aborted || name === "AbortError";
    // A seek drops the playback section it no longer needs: nothing went wrong.
    if (!(stopped && routine)) appLog("api", stopped ? "stopped" : "unreachable", { ...fields, ms: elapsed(started), name,
      error: stopped ? undefined : withoutAddresses(String(error)) }, { level: stopped ? "info" : "warn" });
    // Still a TypeError, as a failed fetch is, in words the editor can read wherever it shows.
    throw stopped || !unanswered(error) ? error : new TypeError(ENGINE_UNREACHABLE, { cause: error });
  }
  responseRequests.set(response, { ...fields, started, signal });
  const status = response.status, ms = elapsed(started);
  if (!response.ok) {
    appLog("api", "failed", { ...fields, status, ms }, { level: "warn" });
  } else if (!routine) {
    appLog("api", "did", { ...fields, status, ms, phase: "headers" });
  } else if (ms >= SLOW_CALL_MS) {
    appLog("api", "slow", { ...fields, status, ms, phase: "headers" });
  }
  return response;
};

const clientTransport = {
  fetch: loggedFetch,
  readResponse: (response: Response) => readLoggedBody(response, () => response.text()),
};

export let api: ScarletApi = IS_MOCK
  ? (mockInstance = new MockClient(() => "mock-token", true))
  : new ScarletClient({ baseUrl: serverUrl, previewFrames: true, ...clientTransport });

let localClient: ScarletClient | undefined;
/** Sensitive window-only operations must never fall back to the active project's engine. */
export async function localRequest<T>(method: string, path: string, body?: unknown, init?: RequestInit): Promise<T> {
  if (!localClient) throw new Error(ENGINE_UNREACHABLE);
  return localClient.request<T>(method, path, body, init);
}
/** Binary previews, like connector credentials, must stay on the local engine. */
export async function localPreview(path: string, body: unknown, signal: AbortSignal): Promise<ArrayBuffer> {
  if (!localClient) throw new Error(ENGINE_UNREACHABLE);
  return localClient.request("POST", path, body, { signal, cache: "no-store" }, data => data);
}
export const localApi = () => localClient ?? api;
export let activeDevice = "";
const peerClients = new Map<string, ScarletApi>();
export function clientForDevice(id?: string): ScarletApi {
  if (!id) return localApi();
  let client = peerClients.get(id);
  if (!client) {
    client = new ScarletClient({ baseUrl: serverUrl + "/api/devices/to/" + encodeURIComponent(id), token: localApi().token, previewFrames: true, ...clientTransport });
    peerClients.set(id,client);
  }
  return client;
}

/**
 * Point the window at another computer's engine without loading it again. Only `switchComputer` (lib/switchComputer.ts)
 * calls it, with the lists and the connection that go with it.
 */
export function setActiveDevice(id: string) {
  api = clientForDevice(id);
  activeDevice = id;
}

export function connectDesktopEngine(url: string, token: string) {
  serverUrl = url;
  localClient = new ScarletClient({ baseUrl: url, token, previewFrames: true, ...clientTransport });
  api = localClient;
  // Settings names no computer in its address. Opened over a project, it leaves the window on that project's.
  if (!window.location.pathname.startsWith("/settings")) activeDevice = projectDevice();
  peerClients.clear();
  if (activeDevice) api = clientForDevice(activeDevice);
  markDesktop(url);
}
