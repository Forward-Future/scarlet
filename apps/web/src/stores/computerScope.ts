import { create, type StoreApi } from "zustand";
import type { AgentHost } from "@scarlet/shared";
import { activeDevice, api, errorMessage } from "../lib/client";
import { changedDuringLoad } from "./changedDuringLoad";
import { readSettings } from "../lib/settingsSaves";
import { sameComputer, setThisComputer, showsThisComputer } from "../lib/computerApi";
import { orderHosts, upsertHost, useHostsStore } from "./hosts";
import { useLutsStore } from "./luts";
import { useSkillsStore } from "./skills";
import { useStyleGuidesStore } from "./styleGuides";
import { useLearnStore } from "./learn";
import { readPromptSuggestions, useUiStore } from "./ui";
import { useYouTubeStore } from "./youtube";

// Settings shows local accounts, but which of the project's models show still needs the other computer's model list.
type Catalog = Pick<ReturnType<typeof useHostsStore.getState>, "hosts" | "status" | "error">;
export const useLinkedProjectCatalog = create<Catalog>(() => ({ hosts: [], status: "idle", error: null }));
const reports = changedDuringLoad<AgentHost>();
let readId = 0;

export function applyLinkedProjectHost(host: AgentHost) {
  reports.set(host.id, host);
  useLinkedProjectCatalog.setState(s => ({ hosts: upsertHost(s.hosts, host), status: "ready", error: null }));
}

export async function refreshLinkedProjectCatalog() {
  if (!showsThisComputer()) return;
  const id = ++readId;
  const read = reports.begin();
  useLinkedProjectCatalog.setState({ status: "loading" });
  try {
    const { hosts } = await api.hosts();
    if (id === readId) useLinkedProjectCatalog.setState({ hosts: orderHosts(read.merge(hosts)), status: "ready", error: null });
  } catch (err) {
    if (id === readId) useLinkedProjectCatalog.setState({ status: "error", error: errorMessage(err) });
  } finally {
    read.end();
  }
}

/** Each list as it was when another computer's took its place, by its computer. This one's is under "". */
const kept = new Map<unknown, Map<string, unknown>>();

function swap<T extends { status?: unknown }>(store: Pick<StoreApi<T>, "getState" | "getInitialState" | "setState">, from: string, to: string,
  carry?: (now: T) => Partial<T>) {
  const now = store.getState();
  const lists = kept.get(store) ?? new Map<string, unknown>();
  const other = (lists.get(to) as T | undefined) ?? store.getInitialState();
  kept.set(store, lists.set(from, now));
  // The read this one waited for was dropped when it left the screen.
  store.setState({ ...other, ...(other.status === "loading" && { status: "idle" }), ...carry?.(now) }, true);
}

/** One computer's models, skills and styles in place of another's, as they were when it was last on screen. */
function swapLists(from: string, to: string, catalog?: Catalog) {
  // The models the editor added by hand, and a refresh under way, are the window's own, whichever computer it shows.
  swap(useHostsStore, from, to, ({ customOpenaiModels, customClaudeModels, customGeminiModels, refreshingModels, refreshingQuota }) =>
    ({ customOpenaiModels, customClaudeModels, customGeminiModels, refreshingModels, refreshingQuota,
      ...(catalog && { ...catalog, status: catalog.status === "loading" && catalog.hosts.length ? "ready" : catalog.status }) }));
  swap(useSkillsStore, from, to);
  swap(useStyleGuidesStore, from, to);
  swap(useLearnStore, from, to);
  swap(useLutsStore, from, to);
  swap(useYouTubeStore, from, to);
}

type Flags = Pick<ReturnType<typeof useUiStore.getState>, "alphaFeaturesLoaded" | "editorUsageLoaded" | "editorRequests" | "sampleThreadId" | "promptSuggestions"> &
  Partial<Pick<ReturnType<typeof useUiStore.getState>, "alphaFeatures">>;
const unread: Flags = { alphaFeaturesLoaded: false, editorUsageLoaded: false, editorRequests: null, sampleThreadId: null, promptSuggestions: false };
const keptFlags = new Map<string, Flags>();

/** The window goes from one computer's project to another's. Whoever calls it reads the lists again (lib/switchComputer.ts). */
export function showComputer(from: string, to: string) {
  swapLists(from, to);
  const { alphaFeatures, alphaFeaturesLoaded, editorUsageLoaded, editorRequests, sampleThreadId, promptSuggestions } = useUiStore.getState();
  keptFlags.set(from, { alphaFeatures, alphaFeaturesLoaded, editorUsageLoaded, editorRequests, sampleThreadId, promptSuggestions });
  // A settings read on its way is the other computer's.
  readPromptSuggestions();
  useUiStore.setState(keptFlags.get(to) ?? unread);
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
  if (on) swapLists(activeDevice, "");
  else swapLists("", activeDevice, useLinkedProjectCatalog.getState());
  const current = sameComputer();
  const suggestions = readPromptSuggestions();
  useUiStore.setState(unread);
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
