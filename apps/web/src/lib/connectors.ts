import type { ConnectorAction, ConnectorFile, ConnectorImport, ConnectorStatus } from "@scarlet/shared";
import { clientForDevice, IS_MOCK, loggedFetch, readLoggedBody } from "./client";

export type { ConnectorStatus, ConnectorFile, ConnectorImport } from "@scarlet/shared";

const requests = new WeakMap<ConnectorFile, string>();
const changes = new EventTarget();
export function watchConnectorImports(refresh: () => void) {
  changes.addEventListener("change", refresh);
  return () => changes.removeEventListener("change", refresh);
}

/** Settings always addresses this computer. The picker and downloads address the project's computer. */
export function connectors(device?: string | null, provider = "google-drive") {
  const path = "/connectors/" + encodeURIComponent(provider);
  async function call<T>(route: string, body?: unknown): Promise<T> {
    const client = clientForDevice(device || undefined);
    const response = await loggedFetch(client.url(path + route), {
      method: body === undefined ? "GET" : "POST", redirect: "error",
      headers: { authorization: "Bearer " + client.token, ...(body !== undefined && { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 404 && device) throw new Error("Update Scarlet on the project computer to use Connectors.");
    const result = await readLoggedBody(response, () => response.json());
    if (!response.ok) throw new Error(result?.error?.message || "Couldn’t reach the connector.");
    return result as T;
  }
  const imports = (projectId: string) => "/projects/" + encodeURIComponent(projectId) + "/imports";
  return {
    status: (): Promise<ConnectorStatus> => IS_MOCK
      ? Promise.resolve({ configured: false, connected: false, connecting: false, allowLinked: false })
      : call("/status"),
    connect: (link?: string) => call<{ authUrl: string }>("/connect", { link }),
    picked: (pickedIds: string[]) => call<{ files: ConnectorFile[] }>("/search", { pickedIds }),
    cancel: () => call<ConnectorStatus>("/cancel", {}),
    disconnect: () => call<ConnectorStatus>("/disconnect", {}),
    allowLinked: (allow: boolean) => call<ConnectorStatus>("/linked", { allow }),
    search: (query: string, pageToken?: string) => call<{ files: ConnectorFile[]; nextPageToken?: string }>("/search", { query, pageToken }),
    async importFiles(projectId: string, files: ConnectorFile[]) {
      const selected = files.map(file => {
        const importId = requests.get(file) ?? crypto.randomUUID();
        requests.set(file, importId);
        return { ...file, importId };
      });
      try { await call(imports(projectId), { files: selected }); }
      finally { changes.dispatchEvent(new Event("change")); }
    },
    list: (projectId: string): Promise<ConnectorImport[]> => IS_MOCK ? Promise.resolve([]) : call(imports(projectId)),
    change: (projectId: string, id: string, action: ConnectorAction) => call<ConnectorImport[]>(imports(projectId) + "/" + encodeURIComponent(id), { action }),
  };
}
