import type { StoreApi } from "zustand";
import { readSettings } from "../lib/settingsSaves";
import { sameComputer, setThisComputer, showsThisComputer } from "../lib/computerApi";
import { useHostsStore } from "./hosts";
import { useLutsStore } from "./luts";
import { useSkillsStore } from "./skills";
import { useStyleGuidesStore } from "./styleGuides";
import { useLearnStore } from "./learn";
import { readPromptSuggestions, useUiStore } from "./ui";
import { useYouTubeStore } from "./youtube";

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
  // The models the editor added by hand, and a refresh under way, are the window's own, whichever computer it shows.
  swap(useHostsStore, ({ customOpenaiModels, customClaudeModels, customGeminiModels, refreshingModels, refreshingQuota }) =>
    ({ customOpenaiModels, customClaudeModels, customGeminiModels, refreshingModels, refreshingQuota }));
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
    useHostsStore.getState().applyModelSettings(settings);
    if (settings.alphaFeatures?.learnFromVideos) void useLearnStore.getState().load();
  }).catch(() => {
    if (current()) useUiStore.setState({ alphaFeaturesLoaded: true });
  });
  void useHostsStore.getState().load();
  void useSkillsStore.getState().load();
  void useStyleGuidesStore.getState().load();
}
