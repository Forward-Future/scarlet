import { appLog, errorName } from "../lib/appLog";
import { projectDevice } from "../lib/deviceScope";

// Changing computers reloads the window. Settings leaves the project's computer connected.
// Keep the original keys for local drafts, which predate links between computers.
const device = typeof window === "undefined" ? "" : projectDevice();
export const draftStorageKey = (base: string) => device ? base + "." + device : base;
const partKey = (part: string) => draftStorageKey(`scarlet.draft.${part}.v1`);

export function draftOwnerKey(projectId: string, threadId?: string) {
  return JSON.stringify([projectId, threadId ?? null]);
}

/** Reuse the old project-only slot for the main composer. A reply, question or note owns its own parts. */
export function draftPartKey(projectId: string, owner: string | null) {
  if (!owner || owner === draftOwnerKey(projectId)) return projectId;
  // The workspace can still be switching projects when the new composer mounts.
  return owner.startsWith(`[${JSON.stringify(projectId)},`) ? owner : projectId;
}

// Retain only the latest failed write for each key. The native quit and update checks
// both ask beforeunload after pending saves settle, including uploads still in progress.
const unsaved = new Map<string, string | null>();
function retryDrafts(event: Event) {
  for (const [key, value] of unsaved) saveDraftValue(key, value);
  if (unsaved.size) event.preventDefault();
}

export function readDraftValue(key: string) {
  return unsaved.has(key) ? unsaved.get(key) : localStorage.getItem(key);
}

export function saveDraftValue(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    if (unsaved.delete(key) && !unsaved.size) window.removeEventListener("beforeunload", retryDrafts);
  } catch (error) {
    if (!unsaved.has(key)) appLog("error", "draft-not-saved", { name: errorName(error) }, { level: "warn" });
    if (!unsaved.size && typeof window !== "undefined") window.addEventListener("beforeunload", retryDrafts);
    unsaved.set(key, value);
  }
}

/** Only the stable references that go with an unsent message. Never save upload paths, previews or engine URLs. */
export function readDraftParts(part: string): Record<string, unknown> {
  try {
    const saved = JSON.parse(readDraftValue(partKey(part)) ?? "{}");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved;
  } catch (error) {
    appLog("error", "draft-unreadable", { kind: part, name: errorName(error) }, { level: "warn" });
  }
  return {};
}

export function saveDraftParts(part: string, saved: Record<string, unknown>) {
  saveDraftValue(partKey(part), Object.keys(saved).length ? JSON.stringify(saved) : null);
}
