import { create, type StoreApi } from "zustand";
import type { AgentHost } from "@scarlet/shared";
import { api, errorMessage } from "../lib/client";
import { changedDuringLoad } from "./changedDuringLoad";
import { readSettings } from "../lib/settingsSaves";
import { sameComputer, setThisComputer, showsThisComputer } from "../lib/computerApi";
import { useHostsStore } from "./hosts";
import { useLutsStore } from "./luts";
import { useSkillsStore } from "./skills";
import { useStyleGuidesStore } from "./styleGuides";
import { useLearnStore } from "./learn";
import { readPromptSuggestions, useUiStore } from "./ui";
import { useYouTubeStore } from "./youtube";

// Settings shows local accounts, but its current-project field still needs the other computer's model list.
type Catalog = Pick<ReturnType<typeof useHostsStore.getState>, "hosts" | "status" | "error">;
export const useLinkedProjectCatalog = create<Catalog>(() => ({ hosts: [], status: "idle", error: null }));
const reports = changedDuringLoad<AgentHost>();
let readId = 0;

export function applyLinkedProjectHost(host: AgentHost) {
  reports.set(host.id, host);
  useLinkedProjectCatalog.setState(s => ({ hosts: [...s.hosts.filter(h => h.id !== host.id), host], status: "ready", error: null }));
}

export async function refreshLinkedProjectCatalog() {
  if (!showsThisComputer()) return;
  const id = ++readId;
  const read = reports.begin();
  useLinkedProjectCatalog.setState({ status: "loading" });
  try {
    const { hosts } = await api.hosts();
    if (id === readId) useLinkedProjectCatalog.setState({ hosts: read.merge(hosts), status: "ready", error: null });
  } catch (err) {
    if (id === readId) useLinkedProjectCatalog.setState({ status: "error", error: errorMessage(err) });
  } finally {
    read.end();
  }
}

/** Each list as it was when the other computer's took its place. */
const kept = new Map<unknown, unknown>();

function swap<T extends { status?: unknown }>(store: Pick<StoreApi<T>, "getState" | "getInitialState" | "setState">, carry?: (now: T) => Partial<T>) {
  const now = store.getState();
  const other = (kept.get(store) as T | undefined) ?? store.getInitialState();
  kept.set(store, now);
  // The read this one waited for was dropped when it left the screen.
  store.setState({ ...other, ...(other.status === "loading" && { status: "idle" }), ...carry?.(now) }, true);
}

/**
 * Show this computer's models, skills and styles, for Settings opened over a project on another computer, or go back to
 * the project's. Those come back as they were, so the project has its model and its skills at once, and are read again.
 */
export function showThisComputer(on: boolean) {
  if (on === showsThisComputer()) return;
  setThisComputer(on);
  readId++;
  if (on) {
    const { hosts, status, error } = useHostsStore.getState();
    useLinkedProjectCatalog.setState({ hosts, status: status === "loading" ? "idle" : status, error });
  }
  // The models the editor added by hand, and a refresh under way, are the window's own, whichever computer it shows.
  const catalog = useLinkedProjectCatalog.getState();
  swap(useHostsStore, ({ customOpenaiModels, customClaudeModels, customGeminiModels, refreshingModels, refreshingQuota }) =>
    ({ customOpenaiModels, customClaudeModels, customGeminiModels, refreshingModels, refreshingQuota,
      ...(!on && { ...catalog, status: catalog.status === "loading" && catalog.hosts.length ? "ready" : catalog.status }) }));
  swap(useSkillsStore);
  swap(useStyleGuidesStore);
  swap(useLearnStore);
  swap(useLutsStore);
  swap(useYouTubeStore);
  const current = sameComputer();
  const suggestions = readPromptSuggestions();
  useUiStore.setState({ alphaFeaturesLoaded: false, editorUsageLoaded: false, editorRequests: null, sampleThreadId: null, promptSuggestions: false });
  void readSettings().then(({ settings, editorRequests, sampleThreadId }) => {
    if (!current()) return;
    const ui = useUiStore.getState();
    ui.setAlphaFeatures(settings.alphaFeatures ?? {});
    ui.setEditorUsage(editorRequests, sampleThreadId);
    suggestions(settings.promptSuggestions);
    if (settings.alphaFeatures?.learnFromVideos) void useLearnStore.getState().load();
  }).catch(() => {
    if (current()) useUiStore.setState({ alphaFeaturesLoaded: true });
  });
  void useHostsStore.getState().load();
  void useSkillsStore.getState().load();
  void useStyleGuidesStore.getState().load();
}
