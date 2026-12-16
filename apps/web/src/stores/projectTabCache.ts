import { fullRenderContext } from "@scarlet/shared";
import type { ShownStrip } from "../components/review/shownStills";
import type { TabStill } from "../components/shell/tabStill";
import type { api } from "../lib/client";
import { openedElsewhere } from "../lib/switchComputer";
import type { ProjectData } from "./project";
import type { ProjectTab } from "./projectTabs";

export interface ProjectTabState {
  workspace?: ProjectData;
  threadEdits: Map<string, { key: string; result: Awaited<ReturnType<typeof api.threadEdits>> }>;
  picture?: { key: string; time: number; frame: HTMLCanvasElement };
  poster?: { url: string; revision?: number; picture: Blob };
  filmstrip?: { key: string; strips: ShownStrip[] };
  still?: TabStill;
}

// Leaving the desk drops these snapshots. Keep at most a grid's worth of projects, never their players.
// A window opens only one computer's copy of a project (openedElsewhere), so an id says which it is.
export class ProjectTabCache {
  private entries = new Map<string, ProjectTabState>();

  /** What is kept of a project, without making room for one that isn't. */
  peek(id: string): ProjectTabState | undefined { return this.entries.get(id); }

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
  retain(tabs: ProjectTab[]) {
    for (const [id, entry] of this.entries) {
      const tab = tabs.find(t => t.id === id && !openedElsewhere(id, t.device));
      const saved = entry.workspace?.project;
      if (!tab || (saved && tab.settings && tab.head !== undefined &&
          fullRenderContext(saved) !== fullRenderContext({ id, head: tab.head, settings: tab.settings }))) {
        this.entries.delete(id);
      }
    }
  }
}
