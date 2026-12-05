import { create } from "zustand";

/** Only the window that asked for Undo knows that the revert failed after the request stopped.
 * Keep that outcome with its attempt, even after the short-lived Undo alert goes away. */
interface UndoConflict {
  changeId: string;
  timing: boolean;
  audio?: { from: number; to: number };
}
interface Receipt {
  read?: boolean;
  conflict?: UndoConflict;
  checkRequested?: boolean;
}
type Receipts = Record<string, Receipt>;
const storageKey = "scarlet.revisionNotices.v1";
function loadReceipts(): Receipts {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}
const useReceipts = create<Receipts>(loadReceipts);
useReceipts.subscribe(items => {
  try { localStorage.setItem(storageKey, JSON.stringify(items)); } catch { /* A storage failure must never mask the Undo result. */ }
});

// A retry has its own task ID and can need attention again. Never persist conversation text.
const key = (project: string, task: string) => `${project}/${task}`;

export function useRevisionReceipt(project: string, task: string) {
  return useReceipts(s => s[key(project, task)]);
}

export function recordRevisionReceipt(project: string, task: string, update: Receipt) {
  const id = key(project, task);
  useReceipts.setState(items => {
    const { [id]: current, ...rest } = items;
    const entries = Object.entries(rest);
    const recent = entries.length >= 500 ? Object.fromEntries(entries.slice(-499)) : rest;
    return { ...recent, [id]: { ...current, ...update } };
  }, true);
}
