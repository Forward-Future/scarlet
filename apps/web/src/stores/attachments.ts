import { create } from "zustand";
import { isLutFileName, TaskAttachment } from "@scarlet/shared";
import { appLog, errorName } from "../lib/appLog";
import { attachmentKind, rememberAttachmentPreview } from "../lib/attachmentKinds";
import { api, errorMessage } from "../lib/client";
import { fileBaseName } from "../lib/format";
import { trackSave } from "../lib/pendingSaves";
import { draftOwnerKey, draftPartKey, draftsByComputer, readDraftParts, saveDraftParts } from "./draftParts";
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
  /** A LUT's name, for the message that waited for it: a LUT goes by its name instead of as a file. */
  mention?: string;
  /** Why it couldn't be added. */
  error?: string;
}

/** How many files one message can carry, as the engine takes them. */
export const MAX_ATTACHMENTS = 20;

interface AttachmentsState {
  /** Indexed by draftPartKey, including the project-only slot for the main composer. */
  byProject: Record<string, PendingAttachment[]>;
  /** By the same draft key: project media asset IDs dragged from the Media shelf into the message box as context. */
  mediaByProject: Record<string, string[]>;
  /** Add files: a browser's or a pasted file's bytes, or a path on this computer, as the desktop app's drops give. */
  add(projectId: string, files: ReadonlyArray<File | { path: string }>): void;
  /** Attach an existing reference without uploading it again or sending the draft. */
  addReference(projectId: string, file: TaskAttachment): boolean;
  remove(draftKey: string, key: string): void;
  /** Reference a project media asset on the next message (deduplicated, up to MAX_ATTACHMENTS). */
  addMedia(projectId: string, mediaId: string): boolean;
  /** Remove a referenced project media asset from the next message. */
  removeMedia(draftKey: string, mediaId: string): void;
  /** Take a draft's files and project media to another draft, with the message they are on. */
  move(from: string, to: string): void;
  /** The files ready to go, once any still being added have landed. `forMessage` when a message on its way out waits for them. */
  settled(draftKey: string, forMessage?: boolean): Promise<PendingAttachment[]>;
  /** Take the files and media references a message carried off the line, with any that failed. */
  sent(projectId: string, keys: readonly string[], mediaIds?: readonly string[], draftKey?: string): void;
}

const uploads = new Map<string, Promise<void>>();
/** Those a sent message waits for. */
const awaited = new Set<string>();
let next = 0;

// The server writes one safe basename in an attachment folder. Drop unknown metadata from older engines.
function fileReference(value: unknown) {
  const saved = TaskAttachment.safeParse(value);
  if (saved.success && /^[a-zA-Z0-9_-]+$/.test(saved.data.id)) {
    return { ...saved.data, name: fileBaseName(saved.data.name) };
  }
}

function savedAttachments() {
  const byProject: AttachmentsState["byProject"] = {};
  const mediaByProject: AttachmentsState["mediaByProject"] = {};
  for (const [id, value] of Object.entries(readDraftParts("files"))) {
    if (!Array.isArray(value)) continue;
    const files = value.slice(0, MAX_ATTACHMENTS).flatMap(file => {
      const attachment = fileReference(file);
      if (!attachment) return [];
      return [{ key: `att-${++next}`, name: attachment.name, mime: attachment.mime, state: "ready" as const, attachment }];
    });
    if (files.length) byProject[id] = files;
  }
  for (const [id, value] of Object.entries(readDraftParts("media"))) {
    if (!Array.isArray(value)) continue;
    const media = value.filter((m): m is string => typeof m === "string" && !!m);
    if (media.length) mediaByProject[id] = [...new Set(media)].slice(0, MAX_ATTACHMENTS);
  }
  return { byProject, mediaByProject };
}

export const useAttachmentsStore = create<AttachmentsState>((set, get) => {
  // The draft a file is on by now. Its message can move to another while the file is still being added.
  const heldBy = (addedTo: string, key: string) =>
    Object.keys(get().byProject).find(id => get().byProject[id]!.some(a => a.key === key)) ?? addedTo;
  const patch = (addedTo: string, key: string, change: Partial<PendingAttachment>) => {
    const draftKey = heldBy(addedTo, key);
    set(state => ({
      byProject: { ...state.byProject, [draftKey]: (state.byProject[draftKey] ?? []).map(a => a.key === key ? { ...a, ...change } : a) },
    }));
  };
  return {
    ...savedAttachments(),
    add: (projectId, files) => {
      // An upload may finish with a different conversation open.
      const owner = useUiStore.getState().draftOwner;
      const draftKey = draftPartKey(projectId, owner);
      // A frame the editor marked goes out as one of the message's files, so it takes one of the places.
      const marked = usePictureMarksStore.getState().byProject[draftKey]?.marks.length ? 1 : 0;
      const room = MAX_ATTACHMENTS - marked - (get().byProject[draftKey]?.length ?? 0);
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
      set(state => ({ byProject: { ...state.byProject, [draftKey]: [...state.byProject[draftKey] ?? [], ...rows.map(r => r.row)] } }));
      for (const { file, row } of rows) {
        // A LUT isn't a file for one message: it is saved for every project, and the message names it.
        if (isLutFileName(row.name)) {
          const saving = useLutsStore.getState().add(file).then(lut => {
            const held = heldBy(draftKey, row.key);
            if (!get().byProject[held]?.some(item => item.key === row.key)) return;
            // Its message is on its way, and what is in the box by now is the next one's.
            if (awaited.has(row.key)) return patch(held, row.key, { state: "ready", mention: lutMention(lut) });
            get().remove(held, row.key);
            const ui = useUiStore.getState();
            // A new edit's files are kept under its project alone, any other draft's under the draft itself.
            const movedTo = held === projectId ? draftOwnerKey(projectId) : held;
            if (ui.draftOwner !== (held === draftKey ? owner : movedTo)) return;
            if (ui.agentDraft.trim()) insertInDraft(lutMention(lut));
            else ui.setAgentDraft(`Use the ${lutMention(lut)} `);
            ui.focusComposer();
          }, (e: unknown) => patch(draftKey, row.key, { state: "failed", error: errorMessage(e) }))
            .finally(() => uploads.delete(row.key));
          uploads.set(row.key, saving);
          continue;
        }
        const upload = trackSave("path" in file ? api.uploadAttachment(projectId, { path: file.path }) : api.uploadAttachment(projectId, file, file.name || undefined))
          .then(({ attachment }) => {
            patch(draftKey, row.key, { state: "ready", attachment, name: attachment.name, mime: attachment.mime ?? row.mime });
          },
            (e: unknown) => {
              appLog("error", "attachment", { project: projectId, pasted: "path" in file ? undefined : true, name: errorName(e) }, { level: "warn" });
              patch(draftKey, row.key, { state: "failed", error: errorMessage(e) });
            })
          .finally(() => uploads.delete(row.key));
        uploads.set(row.key, upload);
      }
    },
    remove: (draftKey, key) => set(state => {
      const removed = (state.byProject[draftKey] ?? []).find(a => a.key === key);
      if (removed?.previewUrl) URL.revokeObjectURL?.(removed.previewUrl);
      return {
        byProject: { ...state.byProject, [draftKey]: (state.byProject[draftKey] ?? []).filter(a => a.key !== key) },
      };
    }),
    addReference: (projectId, file) => {
      const draftKey = draftPartKey(projectId, useUiStore.getState().draftOwner);
      const rows = get().byProject[draftKey] ?? [];
      if (rows.some(row => row.attachment?.id === file.id)) return true;
      const marked = usePictureMarksStore.getState().byProject[draftKey]?.marks.length ? 1 : 0;
      if (rows.length + marked >= MAX_ATTACHMENTS) return false;
      const attachment = TaskAttachment.parse(file);
      const row = { key: `att-${++next}`, name: attachment.name, mime: attachment.mime, state: "ready" as const, attachment };
      set(state => ({ byProject: { ...state.byProject, [draftKey]: [...rows, row] } }));
      return true;
    },
    addMedia: (projectId, mediaId) => {
      const draftKey = draftPartKey(projectId, useUiStore.getState().draftOwner);
      const current = get().mediaByProject?.[draftKey] ?? [];
      if (current.includes(mediaId) || current.length >= MAX_ATTACHMENTS) return false;
      set(state => ({
        mediaByProject: { ...state.mediaByProject, [draftKey]: [...(state.mediaByProject?.[draftKey] ?? []), mediaId] },
      }));
      return true;
    },
    removeMedia: (draftKey, mediaId) => set(state => ({
      mediaByProject: { ...state.mediaByProject, [draftKey]: (state.mediaByProject?.[draftKey] ?? []).filter(id => id !== mediaId) },
    })),
    move: (from, to) => set(state => {
      const files = state.byProject[from] ?? [], media = state.mediaByProject?.[from] ?? [];
      if (from === to || (!files.length && !media.length)) return {};
      return {
        byProject: { ...state.byProject, [from]: [], [to]: [...state.byProject[to] ?? [], ...files] },
        mediaByProject: { ...state.mediaByProject, [from]: [], [to]: [...new Set([...state.mediaByProject?.[to] ?? [], ...media])] },
      };
    }),
    settled: async (draftKey, forMessage) => {
      const batch = get().byProject[draftKey] ?? [];
      const keys = new Set(batch.map(a => a.key));
      if (forMessage) for (const key of keys) awaited.add(key);
      await Promise.all(batch.flatMap(a => uploads.get(a.key) ?? []));
      for (const key of keys) awaited.delete(key);
      return (get().byProject[draftKey] ?? []).filter(a => keys.has(a.key) && a.state === "ready");
    },
    sent: (projectId, keys, mediaIds, draftKey = projectId) => set(state => {
      const remaining = (state.byProject[draftKey] ?? []).filter(file => {
        if (!keys.includes(file.key)) return true;
        if (file.previewUrl) {
          if (file.attachment) rememberAttachmentPreview(projectId, file.attachment.id, file.previewUrl);
          else URL.revokeObjectURL?.(file.previewUrl);
        }
        return false;
      });
      return {
        byProject: { ...state.byProject, [draftKey]: remaining },
        ...(mediaIds?.length && {
          mediaByProject: { ...state.mediaByProject, [draftKey]: (state.mediaByProject?.[draftKey] ?? []).filter(id => !mediaIds.includes(id)) },
        }),
      };
    }),
  };
});

// A file becomes restorable when the engine has copied it into this project. The next launch gets a fresh preview.
useAttachmentsStore.subscribe((state, previous) => {
  if (state.byProject !== previous.byProject) {
    const saved: Record<string, TaskAttachment[]> = {};
    for (const [project, rows] of Object.entries(state.byProject)) {
      const files = rows.flatMap(row => row.state === "ready" ? fileReference(row.attachment) ?? [] : []);
      if (files.length) saved[project] = files;
    }
    saveDraftParts("files", saved);
  }
  if (state.mediaByProject !== previous.mediaByProject) {
    saveDraftParts("media", Object.fromEntries(Object.entries(state.mediaByProject).filter(([, ids]) => ids.length)));
  }
});
draftsByComputer({
  now: () => {
    const { byProject, mediaByProject } = useAttachmentsStore.getState();
    return { byProject, mediaByProject };
  },
  show: left => useAttachmentsStore.setState(left ?? savedAttachments()),
});
