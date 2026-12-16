import { fullRenderContext, type ProjectSummary } from "@scarlet/shared";
import { projectAddress } from "../lib/deviceScope";

export type ProjectTab = Pick<ProjectSummary, "id" | "name" | "poster" | "activity" | "updatedAt"> &
  Partial<Pick<ProjectSummary, "pendingChanges" | "head" | "settings" | "duration">> & {
    key: string;
    device?: string;
    offline?: boolean;
  };

export function hasActiveEdit(tab: ProjectTab) {
  return tab.activity?.some(item => item.kind === "editing" && !item.paused) ?? false;
}

export function tabKey(id: string, device?: string) {
  return (device || "local") + "/" + id;
}

export function projectTab(project: ProjectSummary, device?: string, offline = false): ProjectTab {
  const { id, name, poster, activity, updatedAt, pendingChanges, head, settings, duration } = project;
  return { key: tabKey(id, device), id, device, name, poster, activity, updatedAt, pendingChanges, head, settings, duration, offline };
}

/** Two mixes can share a timeline head while rendering at different sizes or frame rates. */
export function previewRevision({ id, head, settings, updatedAt }: Pick<ProjectTab, "id" | "head" | "settings" | "updatedAt">) {
  return head && settings ? fullRenderContext({ id, head, settings }) : head ?? updatedAt;
}

export function reorderTabs(tabs: ProjectTab[], from: string, to: string) {
  const source = tabs.findIndex(t => t.key === from);
  const target = tabs.findIndex(t => t.key === to);
  if (source < 0 || target < 0 || source === target) return tabs;
  const next = tabs.slice();
  next.splice(source, 1);
  next.splice(target, 0, tabs[source]!);
  return next;
}

/** Keep monitors where they are when the editor picks another one. New projects replace the last slot. */
export function gridTabs(tabs: ProjectTab[], activeKey: string, previous: string[]) {
  if (tabs.length <= 4) return tabs;
  const keep = new Set(previous);
  const visible = tabs.filter(tab => keep.has(tab.key)).slice(0, 4);
  for (const tab of tabs) {
    if (visible.length === 4) break;
    if (!keep.has(tab.key)) visible.push(tab);
  }
  const active = tabs.find(tab => tab.key === activeKey);
  if (active && !visible.includes(active)) visible[3] = active;
  return tabs.filter(tab => visible.includes(tab));
}

export type TabPlace = {
  time: number;
  speed?: number;
  open?: string;
  source?: { id: string; time: number };
  media?: boolean;
  transcript?: boolean;
};

export function tabPlace(params: URLSearchParams, fallbackTime: number): TabPlace {
  const source = params.get("resumeSource");
  return {
    time: params.has("t") ? Number(params.get("t")) : fallbackTime,
    speed: Number(params.get("speed")) || undefined,
    open: params.get("open") || undefined,
    source: source ? { id: source, time: Number(params.get("sourceTime")) } : undefined,
    media: params.get("panel") === "media",
    transcript: params.get("transcript") === "1",
  };
}
export type TabSession = { tabs: ProjectTab[]; places: Map<string, TabPlace>; grid: boolean; fromGrid?: boolean; visible: string[] };
const storageKey = "scarlet.projectTabs";

/** Only keep names, addresses and positions across launches. Catalog details come from the owning computer. */
export function saveTabs({ tabs, places, grid, fromGrid, visible }: TabSession) {
  const raw = JSON.stringify({
    tabs: tabs.map(({ id, device, name, key }) => ({ id, device, name, place: places.get(key) })),
    grid, fromGrid, visible,
  });
  try {
    if (localStorage.getItem(storageKey) !== raw) localStorage.setItem(storageKey, raw);
  } catch {
    // Keep the previous window-only behavior across linked computer reloads if the disk is full.
    try { sessionStorage.setItem(storageKey, raw); } catch { /* The open tabs still work in memory. */ }
    return;
  }
  try { sessionStorage.removeItem(storageKey); } catch { /* No session copy. */ }
}

export function loadTabs(): TabSession {
  const session: TabSession = { tabs: [], places: new Map(), grid: false, visible: [] };
  let temporary: string | null = null;
  try { temporary = sessionStorage.getItem(storageKey); } catch { /* Read the durable copy. */ }
  try {
    const stored = JSON.parse(temporary ?? localStorage.getItem(storageKey) ?? "null");
    if (!Array.isArray(stored?.tabs)) return session;
    for (const item of stored.tabs) {
      if (!item || typeof item.id !== "string" || !/^[\w-]+$/.test(item.id) || typeof item.name !== "string") continue;
      const { id, device, name, place } = item;
      if (device != null && (typeof device !== "string" || !/^[a-f0-9-]{36}$/.test(device))) continue;
      const key = tabKey(id, device);
      if (session.tabs.some(t => t.key === key)) continue;
      session.tabs.push({ id, device, name, key });
      if (Number.isFinite(place?.time) && place.time >= 0) session.places.set(key, {
        time: place.time, speed: Number.isFinite(place.speed) ? place.speed : undefined,
        open: typeof place.open === "string" ? place.open : undefined,
        source: typeof place.source?.id === "string" && Number.isFinite(place.source.time) && place.source.time >= 0
          ? { id: place.source.id, time: place.source.time } : undefined,
        media: place.media === true,
        transcript: place.transcript === true,
      });
    }
    session.grid = stored.grid === true;
    if (!session.grid && stored.fromGrid === true) session.fromGrid = true;
    session.visible = session.tabs.filter(tab => Array.isArray(stored.visible) && stored.visible.includes(tab.key)).map(tab => tab.key);
  } catch { /* A damaged session opens just the requested project. */ }
  return session;
}

export const PROJECT_TRASHED = "scarlet:project-trashed";

/** Projects is outside the tab strip. A slow move can also finish after the editor reopens. */
export function closeTrashedTab(key: string) {
  const session = loadTabs();
  const tabs = session.tabs.filter(tab => tab.key !== key);
  if (tabs.length !== session.tabs.length) {
    saveTabs(tabs.length
      ? { ...session, tabs, visible: session.visible.filter(k => k !== key) }
      : { tabs: [], places: new Map(), grid: false, visible: [] });
  }
  window.dispatchEvent(new CustomEvent(PROJECT_TRASHED, { detail: key }));
}

export function tabAddress(tab: ProjectTab, place?: TabPlace) {
  const address = projectAddress(tab.id, tab.device);
  if (!place) return address;
  const params = new URLSearchParams({ t: String(place.time) });
  if (place.speed) params.set("speed", String(place.speed));
  if (place.open) params.set("open", place.open);
  if (place.source) {
    params.set("resumeSource", place.source.id);
    params.set("sourceTime", String(place.source.time));
  }
  if (place.media) params.set("panel", "media");
  if (place.transcript) params.set("transcript", "1");
  return address + (tab.device ? "&" : "?") + params;
}
