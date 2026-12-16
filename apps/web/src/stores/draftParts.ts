import { appLog, errorName } from "../lib/appLog";
import { projectDevice } from "../lib/deviceScope";

// Each computer's drafts are saved apart: two can hold a copy of the same project. Settings leaves the project's
// computer connected. Keep the original keys for local drafts, which predate links between computers.
let device = typeof window === "undefined" ? "" : projectDevice();
export const draftStorageKey = (base: string) => device ? base + "." + device : base;

const holders = new Set<(from: string) => void>();
/**
 * Give a store the drafts of the computer the window shows. `now` is what isn't all saved, such as a file that couldn't
 * be added: a computer the window was on before gets that back as it was left, and any other `undefined`.
 */
export function draftsByComputer<T>({ now, show }: { now?(): T; show(left: T | undefined): void }) {
  const kept = new Map<string, T>();
  holders.add(from => {
    if (now) kept.set(from, now());
    show(kept.get(device));
  });
}

/** A tab took the window to another computer without loading it again (lib/switchComputer.ts). */
export function showDraftsOf(computer: string) {
  const from = device;
  if (from === computer) return;
  device = computer;
  for (const change of holders) change(from);
}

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
