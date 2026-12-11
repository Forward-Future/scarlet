import { useSyncExternalStore } from "react";
import { readDraftValue, saveDraftValue } from "../stores/draftParts";

export function readChoice(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function rememberChoice(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* Keep the control usable when storage is unavailable. */ }
}

const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function draftText(key: string) {
  try { return readDraftValue(key) ?? null; } catch { return null; }
}

function writeText(key: string, value: string | null) {
  saveDraftValue(key, value);
  for (const listener of listeners) listener();
}

/** A missing value differs from intentionally blank text, e.g. a description with the chapters removed. */
export function useLocalText(key: string) {
  const value = useSyncExternalStore(subscribe, () => draftText(key));
  return [value, (text: string | null) => writeText(key, text)] as const;
}

export function useMessageDraft(key: string) {
  const [draft, change] = useLocalText(key);
  return [draft ?? "", (text: string) => change(text || null)] as const;
}

/** Creating a session can change the route before a first attachment or message has succeeded. */
export function moveMessageDraft(from: string, to: string) {
  const text = draftText(from);
  if (!text || from === to) return;
  writeText(to, text);
  writeText(from, null);
}

export function clearSentDraft(key: string, sent: string) {
  if (draftText(key) === sent) writeText(key, null);
}
