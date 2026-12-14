import { fullRenderContext } from "@scarlet/shared";
import type { ShownStrip } from "../components/review/shownStills";
import type { api } from "../lib/client";
import type { ProjectData } from "./project";
import type { ProjectTab } from "./projectTabs";

export interface ProjectTabState {
  workspace?: ProjectData;
  threadEdits: Map<string, { key: string; result: Awaited<ReturnType<typeof api.threadEdits>> }>;
  picture?: { key: string; time: number; frame: HTMLCanvasElement };
  poster?: { url: string; revision?: number; picture: Blob };
  filmstrip?: { key: string; strips: ShownStrip[] };
}

// One desk belongs to one computer. Switching computers or leaving the desk drops
// these snapshots. Keep at most a grid's worth of projects, never their players.
export class ProjectTabCache {
  private entries = new Map<string, ProjectTabState>();

  forProject(id: string): ProjectTabState {
    const previous = this.entries.get(id);
    if (previous) return previous;
    const entry: ProjectTabState = { threadEdits: new Map() };
    this.entries.set(id, entry);
    if (this.entries.size > 4) this.entries.delete(this.entries.keys().next().value!);
    return entry;
  }

  remember(current: ProjectData) {
    const entry = this.forProject(current.id);
    this.entries.delete(current.id);
    entry.workspace = current;
    this.entries.set(current.id, entry);
  }

  // The library can already know about a different cut or format. Never bring
  // back that tab's old picture or edits while reading the newer one.
  retain(tabs: ProjectTab[], device?: string) {
    for (const [id, entry] of this.entries) {
      const tab = tabs.find(t => t.id === id && t.device === device);
      const saved = entry.workspace?.project;
      if (!tab || (saved && tab.settings && tab.head !== undefined &&
          fullRenderContext(saved) !== fullRenderContext({ id, head: tab.head, settings: tab.settings }))) {
        this.entries.delete(id);
      }
    }
  }
}
