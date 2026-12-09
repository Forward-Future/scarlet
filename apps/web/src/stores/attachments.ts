import { create } from "zustand";
import { isLutFileName, type TaskAttachment } from "@scarlet/shared";
import { appLog, errorName } from "../lib/appLog";
import { attachmentKind, rememberAttachmentPreview } from "../lib/attachmentKinds";
import { api, errorMessage } from "../lib/client";
import { fileBaseName } from "../lib/format";
import { lutMention, useLutsStore } from "./luts";
import { usePictureMarksStore } from "./pictureMarks";
import { insertInDraft, useUiStore } from "./ui";

/** A file dropped or pasted on the message box, on its way into the project or there, waiting for the next message. */
export interface PendingAttachment {
  key: string;
  name: string;
  state: "adding" | "ready" | "failed";
  mime?: string;
  previewUrl?: string;
  attachment?: TaskAttachment;
  /** Why it couldn't be added. */
  error?: string;
}

/** How many files one message can carry, as the engine takes them. */
export const MAX_ATTACHMENTS = 20;

interface AttachmentsState {
  /** By project: the next message there carries them, whichever request the box is aimed at. */
  byProject: Record<string, PendingAttachment[]>;
  /** By project: project media asset IDs dragged from the Media shelf into the message box as context. */
  mediaByProject: Record<string, string[]>;
  /** Add files: a browser's or a pasted file's bytes, or a path on this computer, as the desktop app's drops give. */
  add(projectId: string, files: ReadonlyArray<File | { path: string }>): void;
  remove(projectId: string, key: string): void;
  /** Reference a project media asset on the next message (deduplicated, up to MAX_ATTACHMENTS). */
  addMedia(projectId: string, mediaId: string): boolean;
  /** Remove a referenced project media asset from the next message. */
  removeMedia(projectId: string, mediaId: string): void;
  /** The files ready to go, once any still being added have landed. */
  settled(projectId: string): Promise<PendingAttachment[]>;
  /** Take the files and media references a message carried off the line, with any that failed. */
  sent(projectId: string, keys: readonly string[], mediaIds?: readonly string[]): void;
}

const uploads = new Map<string, Promise<void>>();
let next = 0;

export const useAttachmentsStore = create<AttachmentsState>((set, get) => {
  const patch = (projectId: string, key: string, change: Partial<PendingAttachment>) => set(state => ({
    byProject: { ...state.byProject, [projectId]: (state.byProject[projectId] ?? []).map(a => a.key === key ? { ...a, ...change } : a) },
  }));
  return {
    byProject: {},
    mediaByProject: {},
    add: (projectId, files) => {
      // A frame the editor marked goes out as one of the message's files, so it takes one of the places.
      const marked = usePictureMarksStore.getState().byProject[projectId]?.marks.length ? 1 : 0;
      const room = MAX_ATTACHMENTS - marked - (get().byProject[projectId]?.length ?? 0);
      const taken = files.slice(0, Math.max(0, room));
      // Counts only: a file's name is the editor's own.
      appLog("action", "attach", { project: projectId, count: taken.length, refused: files.length - taken.length || undefined,
        pasted: files.filter(file => !("path" in file)).length || undefined }, { level: taken.length < files.length ? "warn" : "info" });
      if (!taken.length) return;
      const rows = taken.map(file => {
        const name = "path" in file ? fileBaseName(file.path) : file.name || "Pasted file";
        const mime = "path" in file ? undefined : file.type || undefined;
        const previewUrl = !("path" in file) && attachmentKind(name, mime) === "image" && typeof URL.createObjectURL === "function"
          ? URL.createObjectURL(file) : undefined;
        return { file, row: { key: `att-${++next}`, name, mime, previewUrl, state: "adding" as const } };
      });
      set(state => ({ byProject: { ...state.byProject, [projectId]: [...state.byProject[projectId] ?? [], ...rows.map(r => r.row)] } }));
      for (const { file, row } of rows) {
        // A LUT isn't a file for one message: it is saved for every project, and the message names it.
        if (isLutFileName(row.name)) {
          const owner = useUiStore.getState().draftOwner;
          const saving = useLutsStore.getState().add(file).then(lut => {
            if (!get().byProject[projectId]?.some(item => item.key === row.key)) return;
            get().remove(projectId, row.key);
            const ui = useUiStore.getState();
            if (ui.draftOwner !== owner) return;
            if (ui.agentDraft.trim()) insertInDraft(lutMention(lut));
            else ui.setAgentDraft(`Use the ${lutMention(lut)} `);
            ui.focusComposer();
          }, (e: unknown) => patch(projectId, row.key, { state: "failed", error: errorMessage(e) }))
            .finally(() => uploads.delete(row.key));
          uploads.set(row.key, saving);
          continue;
        }
        const upload = ("path" in file ? api.uploadAttachment(projectId, { path: file.path }) : api.uploadAttachment(projectId, file, file.name || undefined))
          .then(({ attachment }) => {
            patch(projectId, row.key, { state: "ready", attachment, name: attachment.name, mime: attachment.mime ?? row.mime });
          },
            (e: unknown) => {
              appLog("error", "attachment", { project: projectId, pasted: "path" in file ? undefined : true, name: errorName(e) }, { level: "warn" });
              patch(projectId, row.key, { state: "failed", error: errorMessage(e) });
            })
          .finally(() => uploads.delete(row.key));
        uploads.set(row.key, upload);
      }
    },
    remove: (projectId, key) => set(state => {
      const removed = (state.byProject[projectId] ?? []).find(a => a.key === key);
      if (removed?.previewUrl) URL.revokeObjectURL?.(removed.previewUrl);
      return {
        byProject: { ...state.byProject, [projectId]: (state.byProject[projectId] ?? []).filter(a => a.key !== key) },
      };
    }),
    addMedia: (projectId, mediaId) => {
      const current = get().mediaByProject?.[projectId] ?? [];
      if (current.includes(mediaId) || current.length >= MAX_ATTACHMENTS) return false;
      set(state => ({
        mediaByProject: { ...state.mediaByProject, [projectId]: [...(state.mediaByProject?.[projectId] ?? []), mediaId] },
      }));
      return true;
    },
    removeMedia: (projectId, mediaId) => set(state => ({
      mediaByProject: { ...state.mediaByProject, [projectId]: (state.mediaByProject?.[projectId] ?? []).filter(id => id !== mediaId) },
    })),
    settled: async projectId => {
      const batch = get().byProject[projectId] ?? [];
      const keys = new Set(batch.map(a => a.key));
      await Promise.all(batch.flatMap(a => uploads.get(a.key) ?? []));
      return (get().byProject[projectId] ?? []).filter(a => keys.has(a.key) && a.state === "ready");
    },
    sent: (projectId, keys, mediaIds) => set(state => {
      const remaining = (state.byProject[projectId] ?? []).filter(file => {
        if (!keys.includes(file.key)) return true;
        if (file.previewUrl) {
          if (file.attachment) rememberAttachmentPreview(projectId, file.attachment.id, file.previewUrl);
          else URL.revokeObjectURL?.(file.previewUrl);
        }
        return false;
      });
      return {
        byProject: { ...state.byProject, [projectId]: remaining },
        ...(mediaIds?.length && {
          mediaByProject: { ...state.mediaByProject, [projectId]: (state.mediaByProject?.[projectId] ?? []).filter(id => !mediaIds.includes(id)) },
        }),
      };
    }),
  };
});
