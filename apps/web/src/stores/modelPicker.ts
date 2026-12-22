import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import { ChatModel } from "@scarlet/timeline";
import { AgentId, ModelTuning as SavedTuning, isExtraProvider, OPT_IN_PROVIDERS, RECOMMENDED_MODELS, type AgentEffort, type ModelOptions } from "@scarlet/shared";
import type { AgentPick } from "../lib/desktop";
import type { OnlineAgent } from "./hosts";

export interface ModelChoice {
  key: string;
  agent: AgentId;
  model?: string;
  name: string;
  label: string;
  custom?: boolean;
  earlyAccess?: boolean;
  imageGenerator?: boolean;
  defaultEffort?: string;
  profiles: ModelOptions[];
}

/** Model labels and IDs can use different separators for the same name. */
export function modelSearchText(text: string): string {
  return text.trim().toLowerCase().replace(/[-\s]+/g, " ");
}

export interface ModelTuning {
  effort?: AgentEffort;
  serviceTier?: string;
}

function modelKey(agent: AgentId, model?: string): string {
  return `${agent}:${model ?? ""}`;
}

/**
 * The effort a model runs at when the editor picked none. A computer that doesn't say (its Scarlet or its CLI is older)
 * doesn't hide what the others report. Computers that report different levels leave it unset.
 */
export function defaultEffortOf(profiles: readonly (ModelOptions | undefined)[]): AgentEffort | undefined {
  const reported = new Set(profiles.flatMap(p => p?.defaultEffort ?? []));
  return reported.size === 1 ? [...reported][0] : undefined;
}

export function modelChoices(agents: OnlineAgent[]): ModelChoice[] {
  return agents.flatMap((agent) => {
    // Choose the provider default only when no host offers a named model, before applying visibility preferences.
    const models = !agent.models.length && agent.modelOptions[""] ? [undefined] : agent.models;
    return models.map((model) => {
      // A request without a model can reach hosts with different local defaults.
      const info = model === undefined && agent.hostNames.length > 1 ? undefined : agent.modelLabels[model ?? ""];
      const name = info?.name ?? model ?? "Provider default";
      const profiles = agent.modelOptions[model ?? ""] ?? [];
      return {
        key: modelKey(agent.id, model),
        agent: agent.id,
        model,
        name,
        label: info?.custom ? `${name} · Custom` : name,
        custom: info?.custom || undefined,
        earlyAccess: profiles.some(p => p?.earlyAccess) || undefined,
        defaultEffort: defaultEffortOf(profiles),
        profiles: profiles.filter(p => p !== undefined),
      };
    });
  });
}

const safeStorage: StateStorage = {
  getItem: (name) => {
    try { return globalThis.localStorage?.getItem(name) ?? null; } catch { return null; }
  },
  setItem: (name, value) => {
    try { globalThis.localStorage?.setItem(name, value); } catch { /* WebView storage may be full or unavailable */ }
  },
  removeItem: (name) => {
    try { globalThis.localStorage?.removeItem(name); } catch { /* ignore */ }
  },
};

interface ModelPreferences {
  hidden: string[];
  /** Models of a provider whose list is opt-in (`OPT_IN_PROVIDERS`) that the editor chose to show. */
  shown: string[];
  favorites: string[];
  /** Copied into each new project when it is created. */
  defaultProjectModel?: AgentPick;
  setDefaultProjectModel(model: AgentPick): void;
  /** The provider whose models are open in Settings › Providers, independent of the model used for edits. */
  settingsProvider?: AgentId;
  setSettingsProvider(provider: AgentId | undefined): void;
  /** Last saved task-model preset chosen or matched on this computer, so edits can show it as edited and offer Update. */
  taskModelPreset?: string;
  setTaskModelPreset(id: string | undefined): void;
  /** Last effort and speed per model, keyed by [project ID, model key] for a project or by model key for the app. */
  tuningByModel: Record<string, ModelTuning>;
  setVisible(keys: string[], visible: boolean): void;
  toggleFavorite(key: string): void;
  setModelTuning(key: string, tuning: ModelTuning): void;
}

export { OPT_IN_PROVIDERS };

const agentOfKey = (key: string) => key.slice(0, Math.max(0, key.indexOf(":"))) as AgentId;
const modelOfKey = (key: string) => {
  const sep = key.indexOf(":");
  return sep >= 0 ? key.slice(sep + 1) : "";
};
const optInProvider = (key: string) => OPT_IN_PROVIDERS.includes(agentOfKey(key));

/** Compare versions only within the same GPT family, leaving other variants opt-in. */
function newerGptRelease(model: string, recommended: readonly string[]): boolean {
  const pattern = /^gpt-(\d+)(?:\.(\d+))?-(.+)$/;
  const next = pattern.exec(model);
  if (!next) return false;
  return recommended.some(id => {
    const current = pattern.exec(id);
    if (!current || current[3] !== next[3]) return false;
    const major = Number(next[1]) - Number(current[1]);
    return major > 0 || (major === 0 && Number(next[2] ?? 0) > Number(current[2] ?? 0));
  });
}

/** Whether a model key matches a provider's recommended frontier defaults (including context-window suffixes like `[1m]`). */
export function isRecommendedModel(key: string): boolean {
  const agent = agentOfKey(key);
  const recommended = RECOMMENDED_MODELS[agent];
  if (!recommended) return false;
  const model = modelOfKey(key);
  if (!model) return true; // Provider default when no named models are advertised.
  const base = model.replace(/\[[^\]]+\]$/, "");
  return recommended.includes(model) || recommended.includes(base)
    || (agent === "codex" && newerGptRelease(base, recommended));
}

/** Whether a model key is disabled by default until explicitly shown or starred. */
function defaultHiddenKey(key: string): boolean {
  if (optInProvider(key)) return true;
  const agent = agentOfKey(key);
  return Boolean(RECOMMENDED_MODELS[agent]) && !isRecommendedModel(key);
}

/** Whether the model with this key is left out of the selector. */
export function isModelHidden(
  prefs: Pick<ModelPreferences, "hidden" | "shown" | "favorites">,
  key: string,
  opts?: { custom?: boolean; earlyAccess?: boolean; providerHasRecommended?: boolean },
): boolean {
  if (prefs.favorites.includes(key)) return false;
  if (prefs.hidden.includes(key)) return true;
  if (prefs.shown.includes(key)) return false;
  if (opts?.custom) return false;
  if (optInProvider(key)) return true;
  if (RECOMMENDED_MODELS[agentOfKey(key)]) {
    if (opts?.earlyAccess || isRecommendedModel(key)) return false;
    if (opts?.providerHasRecommended === false) return false;
    return true;
  }
  return false;
}

/** Resolve the provider defaults once per catalog, even when several task pickers use the same choices. */
export function hiddenModelChoices<T extends Pick<ModelChoice, "agent" | "key" | "custom" | "earlyAccess">>(
  prefs: Pick<ModelPreferences, "hidden" | "shown" | "favorites">,
  choices: readonly T[],
): Set<T> {
  const recommended = new Set<AgentId>();
  for (const { agent, key } of choices) {
    if (RECOMMENDED_MODELS[agent] && !recommended.has(agent) && isRecommendedModel(key)) recommended.add(agent);
  }
  return new Set(choices.filter(choice => isModelHidden(prefs, choice.key, {
    custom: choice.custom, earlyAccess: choice.earlyAccess,
    providerHasRecommended: recommended.has(choice.agent),
  })));
}

// Keep independent choices when a previous build saved only some of them. Never
// spread an untrusted snapshot over store methods or require a provider to be online.
function restorePreferences(raw: unknown, current: ModelPreferences): ModelPreferences {
  if (!raw || typeof raw !== "object") return current;
  const saved = raw as Partial<ModelPreferences>;
  const keys = (list: unknown) => Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : [];
  const model = ChatModel.safeParse(saved.defaultProjectModel);
  const provider = AgentId.safeParse(saved.settingsProvider);
  const tuningByModel: Record<string, ModelTuning> = {};
  for (const [key, value] of Object.entries(saved.tuningByModel ?? {})) {
    const tuning = SavedTuning.safeParse(value);
    if (tuning.success && key.includes(":")) tuningByModel[key] = tuning.data;
  }
  return {
    ...current,
    hidden: keys(saved.hidden), shown: keys(saved.shown), favorites: keys(saved.favorites),
    defaultProjectModel: model.success ? model.data : undefined,
    settingsProvider: provider.success ? provider.data : undefined,
    taskModelPreset: typeof saved.taskModelPreset === "string" && saved.taskModelPreset ? saved.taskModelPreset : undefined,
    tuningByModel,
  };
}

/** Local to this editor's profile. Frontier defaults and local models show by default; other models are opt-in. */
export const useModelPreferences = create<ModelPreferences>()(persist((set) => ({
  hidden: [],
  shown: [],
  favorites: [],
  setDefaultProjectModel: (defaultProjectModel) => set({ defaultProjectModel }),
  setSettingsProvider: (settingsProvider) => set({ settingsProvider }),
  setTaskModelPreset: (taskModelPreset) => set({ taskModelPreset }),
  tuningByModel: {},
  setVisible: (keys, visible) => set((state) => {
    // A model explicitly shown by the editor should stay visible even if a later
    // release removes it from the recommended list.
    const shownKeys = keys.filter(k => defaultHiddenKey(k) || state.hidden.includes(k));
    const hideableKeys = keys.filter(k => !optInProvider(k));
    return {
      hidden: visible ? state.hidden.filter((k) => !keys.includes(k)) : [...new Set([...state.hidden, ...hideableKeys])],
      shown: visible ? [...new Set([...state.shown, ...shownKeys])] : state.shown.filter((k) => !keys.includes(k)),
      favorites: visible ? state.favorites : state.favorites.filter((k) => !keys.includes(k)),
    };
  }),
  toggleFavorite: (key) => set((state) => ({
    favorites: state.favorites.includes(key) ? state.favorites.filter((k) => k !== key) : [...state.favorites, key],
    hidden: state.hidden.filter((k) => k !== key),
  })),
  setModelTuning: (key, tuning) => set((state) => {
    const clean: ModelTuning = {};
    if (tuning.effort) clean.effort = tuning.effort;
    if (tuning.serviceTier) clean.serviceTier = tuning.serviceTier;
    return { tuningByModel: { ...state.tuningByModel, [key]: clean } };
  }),
}), { name: "scarlet.modelPicker.v1", storage: createJSONStorage(() => safeStorage), merge: restorePreferences }));

/** A saved project choice stays usable even when hidden. App defaults still respect explicit visibility. */
export function visibleModelChoices(
  available: ModelChoice[], pick: AgentPick, prefs: Pick<ModelPreferences, "hidden" | "shown" | "favorites">,
  scope: "app" | "project" = "app",
) {
  const hidden = hiddenModelChoices(prefs, available);
  return available.filter(m => !hidden.has(m) ||
    (m.agent === pick.agent && m.model === pick.model &&
      (scope === "project" || (!prefs.hidden.includes(m.key) && !OPT_IN_PROVIDERS.includes(m.agent)))));
}

export function selectVisibleModel(choices: ModelChoice[], pick: AgentPick, agents: OnlineAgent[], favorites: readonly string[] = []) {
  const forAgent = choices.filter((m) => m.agent === pick.agent);
  const pool = forAgent.length ? forAgent : choices;
  const preferredDefault = agents.find((a) => a.id === pool[0]?.agent)?.defaultModel;
  return forAgent.find((m) => m.model === pick.model)
    ?? pool.find(m => favorites.includes(m.key))
    ?? pool.find((m) => m.agent === pool[0]?.agent && m.model === preferredDefault)
    ?? pool[0];
}

/** Only an explicit new-project default is a pin. Resolve an inherited app choice just as unpinned chat does. */
export function newProjectModel(appModel: AgentPick, agents: OnlineAgent[], prefs: ModelPreferences): AgentPick | undefined {
  if (prefs.defaultProjectModel) return prefs.defaultProjectModel;
  const choices = visibleModelChoices(modelChoices(agents), appModel, prefs);
  const selected = selectVisibleModel(choices, appModel, agents, prefs.favorites);
  // Keep a saved local or private endpoint offline rather than switching its projects to a cloud provider.
  if (appModel.model && isExtraProvider(appModel.agent) && !OPT_IN_PROVIDERS.includes(appModel.agent)
    && selected?.agent !== appModel.agent) return appModel;
  // A sample opened before sign-in should work with whichever model the editor signs in with later.
  if (!selected) return undefined;
  if (selected.agent === appModel.agent && selected.model === appModel.model) return appModel;
  return { agent: selected.agent, model: selected.model, ...prefs.tuningByModel[selected.key] };
}
