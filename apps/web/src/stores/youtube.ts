import type { YouTubeConnectionStatus, YouTubeUploadJob } from "@scarlet/shared";
import { create } from "zustand";
import { activeDevice, api } from "../lib/client";
import { computerApi, sameComputer, showsThisComputer } from "../lib/computerApi";

interface YouTubeState {
  status: YouTubeConnectionStatus | null;
  loaded: boolean;
  /** Latest upload job per project so progress & Studio link survive closing and reopening Export. */
  uploads: Record<string, YouTubeUploadJob | undefined>;
  /** The finished job the editor put away with Upload again, per project. The engine still lists it. */
  dismissed: Record<string, string | undefined>;
  loadStatus(): Promise<YouTubeConnectionStatus | null>;
  applyStatus(status: YouTubeConnectionStatus): void;
  loadProjectUploads(projectId: string): Promise<YouTubeUploadJob[]>;
  applyUpload(upload: YouTubeUploadJob): void;
  clearUpload(projectId: string): void;
}

/** What the editor reads when an upload's job is gone from the engine, which keeps them in memory only. */
const UPLOAD_STOPPED = "The upload stopped before it finished.";
const inProgress = (phase: YouTubeUploadJob["phase"]) => phase === "queued" || phase === "rendering" || phase === "uploading";

export const useYouTubeStore = create<YouTubeState>((set, get) => ({
  status: null,
  loaded: false,
  uploads: {},
  dismissed: {},
  async loadStatus() {
    // A reconnect refreshes both lists, even outside Export. Only local Settings can read an account over a linked project.
    if (activeDevice && !showsThisComputer()) return null;
    const current = sameComputer();
    try {
      const { status } = await computerApi().youtubeStatus();
      if (!current()) return null;
      set({ status, loaded: true });
      return status;
    } catch {
      return null;
    }
  },
  applyStatus(status) {
    set({ status, loaded: true });
  },
  async loadProjectUploads(projectId) {
    if (activeDevice) return [];
    const before = get().uploads[projectId];
    try {
      const { uploads } = await api.youtubeUploads(projectId);
      const latest = uploads[0];
      if (latest) {
        if (latest.id !== get().dismissed[projectId]) set(s => ({ uploads: { ...s.uploads, [projectId]: latest } }));
      } else {
        // An upload under way that the engine no longer lists stopped with the engine, as when it restarted. One that
        // started while the list was being read isn't in it yet, and stays.
        const kept = get().uploads[projectId];
        if (kept && kept.id === before?.id && inProgress(kept.phase)) {
          set(s => ({ uploads: { ...s.uploads, [projectId]: { ...kept, phase: "failed", error: UPLOAD_STOPPED } } }));
        }
      }
      return uploads;
    } catch {
      return [];
    }
  },
  applyUpload(upload) {
    set(s => ({ uploads: { ...s.uploads, [upload.projectId]: upload } }));
  },
  clearUpload(projectId) {
    set(s => {
      const uploads = { ...s.uploads };
      const dismissed = { ...s.dismissed, [projectId]: uploads[projectId]?.id ?? s.dismissed[projectId] };
      delete uploads[projectId];
      return { uploads, dismissed };
    });
  },
}));
