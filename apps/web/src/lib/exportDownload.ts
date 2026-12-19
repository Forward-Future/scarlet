import { createStore } from "zustand";
import { withoutAddresses } from "./appLog";
import { clientForDevice, errorMessage } from "./client";
import { desktop, type ExportCopyProgress } from "./desktop";
import { fileBaseName } from "./fileName";

interface CopyState {
  busy: boolean;
  progress?: ExportCopyProgress;
  cancel?: () => void;
  localPath?: string;
  error?: string;
  getFile(): Promise<void>;
}

export interface LinkedVideo {
  renderId: string;
  name: string;
  context: string;
  /** Older hosts only provide the render. Current hosts also identify the published file. */
  downloadId?: string;
  /** Its mix, whether it is only a part, and the files kept beside it, as on the saved file (`SavedFile`). An earlier Scarlet wrote none of them. */
  mix?: string;
  part?: true;
  others?: LinkedVideo[];
}

const linkedExportKey = (device: string, project: string) => `scarlet.linkedExport.${device}.${project}`;

// Switching computers reloads the window. Never persist a folder, save ticket or authorized URL.
export function rememberLinkedExport(device: string, project: string, video?: LinkedVideo) {
  try {
    const key = linkedExportKey(device, project);
    if (video) localStorage.setItem(key, JSON.stringify(video));
    else localStorage.removeItem(key);
  } catch { /* The current window still has the result. */ }
}

export function lastLinkedExport(device: string, project: string): LinkedVideo | undefined {
  try {
    const raw = localStorage.getItem(linkedExportKey(device, project));
    if (!raw) return;
    const { others: beside = [], ...newest } = JSON.parse(raw);
    const [last, ...others] = [newest, ...beside].flatMap(readLinkedVideo);
    return last && { ...last, ...(others.length > 0 && { others }) };
  } catch { return; }
}

function readLinkedVideo({ renderId, name, context, downloadId, mix, part }: Record<string, unknown>): LinkedVideo[] {
  if (typeof renderId !== "string" || !/^rnd_[\w-]+$/.test(renderId) || typeof context !== "string"
    || typeof name !== "string" || !/^[^/\\]+\.mp4$/i.test(name)
    || (downloadId !== undefined && (typeof downloadId !== "string" || !/^[a-f\d-]{36}$/i.test(downloadId)))) return [];
  return [{ renderId, name, context, downloadId, ...(typeof mix === "string" && { mix }), ...(part === true && { part }) }];
}

/** Both places offering Get file own the same transfer. Resolve the link only after the editor chooses a file. */
export function exportDownload(deviceId: string, video: LinkedVideo) {
  return createStore<CopyState>((set, get) => ({
    busy: false,
    async getFile() {
      if (get().busy) return;
      set({ busy: true, error: undefined });
      const controller = new AbortController();
      let ticket: number | undefined;
      try {
        const choice = await desktop.chooseVideoExport(fileBaseName(video.name));
        if (!choice) return;
        ticket = choice.ticket;
        const client = clientForDevice(deviceId);
        const url = video.downloadId ? client.fileUrl(`/exports/${encodeURIComponent(video.downloadId)}/file`) : client.renderFileUrl(video.renderId);
        set({ cancel: () => controller.abort(), progress: { bytes: 0 } });
        const localPath = await desktop.getVideoExport(ticket, url, progress => {
          if (!controller.signal.aborted && ticket !== undefined) set({ progress });
        }, controller.signal);
        ticket = undefined;
        set({ localPath });
      } catch (err) {
        if (controller.signal.aborted) return;
        const message = withoutAddresses(errorMessage(err));
        if (message.includes("could not deliver the file (404")) {
          set({ error: "Copy unavailable. Check Scarlet Exports on the other computer." });
        } else if (/could not deliver the file \(50[234]/.test(message)) {
          set({ error: "Couldn’t reach the other computer. Reconnect and try again." });
        } else {
          set({ error: message });
        }
      } finally {
        if (ticket !== undefined) await desktop.discardVideoExport(ticket).catch(() => {});
        set({ busy: false, cancel: undefined, progress: undefined });
      }
    },
  }));
}

export type ExportDownload = ReturnType<typeof exportDownload>;
