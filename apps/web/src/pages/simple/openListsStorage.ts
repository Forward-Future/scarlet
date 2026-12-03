import type { SafeEditsSort } from "./railStore";
import type { OpenList } from "./types";

const isOpenList = (list: unknown): list is NonNullable<OpenList> => list === "need" || list === "working" || list === "done";
const SAFE_EDITS_SORT_KEY = "scarlet.safeEditsSort.v1";

/** Remember whether the editor views Safe edits in timeline order (default) or grouped by request. */
export function savedSafeEditsSort(): SafeEditsSort {
  try {
    return localStorage.getItem(SAFE_EDITS_SORT_KEY) === "request" ? "request" : "time";
  } catch {
    return "time";
  }
}

export function saveSafeEditsSort(sort: SafeEditsSort) {
  try {
    if (sort === "request") localStorage.setItem(SAFE_EDITS_SORT_KEY, sort);
    else localStorage.removeItem(SAFE_EDITS_SORT_KEY);
  } catch { /* Without storage the preference lasts for this session only. */ }
}

/**
 * The list each request had open in the chat, kept per project: after Scarlet restarts the chat comes back as it was,
 * and a request about one edit still sits under that edit's row instead of dropping below a list that doesn't have it.
 */
const openListsKey = (projectId: string) => `scarlet.openLists.v1:${projectId}`;

export function savedOpenLists(projectId: string): Record<string, OpenList> {
  try {
    const saved = JSON.parse(localStorage.getItem(openListsKey(projectId)) ?? "null") as unknown;
    if (!saved || typeof saved !== "object") return {};
    return Object.fromEntries(Object.entries(saved).filter(([, list]) => isOpenList(list))) as Record<string, OpenList>;
  } catch {
    return {};
  }
}

export function saveOpenLists(projectId: string, lists: Record<string, OpenList>) {
  try {
    const open = Object.fromEntries(Object.entries(lists).filter(([, list]) => isOpenList(list)));
    if (Object.keys(open).length) localStorage.setItem(openListsKey(projectId), JSON.stringify(open));
    else localStorage.removeItem(openListsKey(projectId));
  } catch { /* Without storage the lists last for this session only. */ }
}
