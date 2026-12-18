import { fullRenderContext, RenderRequest, ScarletApiError, type Render } from "@scarlet/shared";
import { ProjectSettings } from "@scarlet/timeline";
import type { ScarletApi } from "./api";
import { engineUnavailable } from "./requestError";

// A request can reach the other computer even if its reply never reaches this one.
// Keep the identity of the original request. The desktop alone retains the save path.
export interface PendingExport {
  projectId: string;
  device: string;
  settings: ProjectSettings;
  request: RenderRequest & { owner: string; version: string; export: NonNullable<RenderRequest["export"]> };
  /** `accepted`: its computer has the job. It is kept to know which computer to ask once the window is elsewhere. */
  mode: "ask" | "automatic" | "accepted" | "cancelled";
  progress: number;
  renderId?: string;
}

const prefix = "scarlet.pendingExport.";
const pendingRequest = RenderRequest.required({ owner: true, version: true, export: true });

export function rememberExport(pending: PendingExport) {
  const { request } = pending;
  const { name, ticket, onHost } = request.export;
  try {
    localStorage.setItem(prefix + request.owner, JSON.stringify({
      ...pending, request: { ...request, export: { name, ticket, onHost } },
    }));
  } catch { /* The open window can still recover this export. */ }
}

export function forgetExport(owner: string) {
  try { localStorage.removeItem(prefix + owner); } catch { /* Storage may be unavailable. */ }
}

export function pendingExports(): PendingExport[] {
  const records: PendingExport[] = [];
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      try {
        const raw = JSON.parse(localStorage.getItem(key) ?? "null");
        const request = pendingRequest.parse(raw.request);
        const settings = ProjectSettings.parse(raw.settings);
        if (key !== prefix + request.owner || !["full", "export"].includes(request.kind) ||
            typeof raw.projectId !== "string" || !/^[\w-]+$/.test(raw.projectId) ||
            typeof raw.device !== "string" || (raw.device && !/^[a-f0-9-]{36}$/.test(raw.device)) ||
            (raw.renderId !== undefined && (typeof raw.renderId !== "string" || !/^[\w-]+$/.test(raw.renderId))) ||
            !["ask", "automatic", "accepted", "cancelled"].includes(raw.mode) ||
            (request.export.onHost && !raw.device) || request.export.deviceId || raw.request.export.savedPath || request.export.path) continue;
        records.push({ projectId: raw.projectId, device: raw.device, request, settings, mode: raw.mode,
          renderId: raw.renderId, progress: Number.isFinite(raw.progress) ? raw.progress : 0 });
      } catch { /* A damaged record must not hide the others. */ }
    }
  } catch { /* A renderer without storage still recovers acknowledged exports from the engine. */ }
  return records;
}

export function matchingExport(renders: Render[], pending: PendingExport) {
  const { request } = pending;
  return renders.find(r => r.projectId === pending.projectId && r.export?.owner === request.owner &&
    r.export.ticket === request.export.ticket && !!r.export.onHost === !!request.export.onHost);
}

export function connectionLost(err: unknown, device: string) {
  return err instanceof ScarletApiError && err.code === "device_offline" ||
    !!device && (engineUnavailable(err) || err instanceof ScarletApiError && [502, 503, 504].includes(err.status));
}

/** A reconnect wakes the export immediately. The timer also covers a link that comes back without a socket event. */
export function waitForReconnect(signal: AbortSignal, delay = 1500, event = "scarlet:reconnected") {
  return new Promise<void>(resolve => {
    if (signal.aborted) return resolve();
    function wake() {
      clearTimeout(timer);
      window.removeEventListener(event, wake);
      signal.removeEventListener("abort", wake);
      resolve();
    }
    const timer = setTimeout(wake, delay);
    window.addEventListener(event, wake);
    signal.addEventListener("abort", wake);
  });
}

/** Reconcile before every retry, including when the response to a retry was itself lost. */
export async function recoverRender(saved: PendingExport, engine: () => ScarletApi, signal: AbortSignal) {
  const { projectId, settings, request, device } = saved;
  let delay = 1500;
  while (!signal.aborted) {
    try {
      const found = matchingExport((await engine().exports()).renders, saved);
      if (signal.aborted) return;
      if (found) return found;
      // A confirmed job must never be replaced when another window settled it.
      if (saved.renderId) throw new Error("The export is no longer available. Open Export to try again.");
      // The timeline version is pinned in the request, but the engine reads the current project format.
      const { project } = await engine().projectHeader(projectId);
      if (signal.aborted) return;
      const head = request.version;
      if (fullRenderContext({ ...project, head }) !== fullRenderContext({ id: projectId, head, settings })) {
        throw new Error("The video format changed. Open Export to choose the new settings.");
      }
      return (await engine().requestRender(projectId, request)).render;
    } catch (error) {
      if (!connectionLost(error, device)) throw error;
      await waitForReconnect(signal, delay);
      delay = Math.min(delay * 2, 15000);
    }
  }
}
