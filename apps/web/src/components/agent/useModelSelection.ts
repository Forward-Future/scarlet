import type { AgentHost } from "@scarlet/shared";
import type { AgentPick } from "../../lib/desktop";
import { isConfiguredAgent, onlineAgents, useHostsStore } from "../../stores/hosts";
import { modelChoices, selectVisibleModel, useModelPreferences, visibleModelChoices } from "../../stores/modelPicker";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { normalizeSpeedTier, supportedOptions } from "./modelOptions";

export const PROJECT_MODEL_UNAVAILABLE = "This project’s model is unavailable. Choose another model.";
export const NO_AGENT_REASON = "Sign in with Claude, ChatGPT or Google to let Scarlet edit";

/** Which agent, model, effort and speed the next instruction goes to, resolved against what is online. */
export function useAgentAvailability(scope: "app" | "project" = "app", projectHosts?: AgentHost[]) {
  const hosts = useHostsStore(s => projectHosts ?? s.hosts);
  const customOpenaiModels = useHostsStore((s) => s.customOpenaiModels);
  const customClaudeModels = useHostsStore((s) => s.customClaudeModels);
  const customGeminiModels = useHostsStore((s) => s.customGeminiModels);
  const appModel = useUiStore((s) => s.agent);
  const projectModel = useProjectStore(s => scope === "project" ? s.current?.project.chatModel : undefined);
  const hidden = useModelPreferences((s) => s.hidden);
  const shown = useModelPreferences((s) => s.shown);
  const favorites = useModelPreferences((s) => s.favorites);
  const tuningByModel = useModelPreferences((s) => s.tuningByModel);
  return agentAvailability({ hosts, customOpenaiModels, customClaudeModels, customGeminiModels }, appModel,
    { hidden, shown, favorites, tuningByModel }, projectModel);
}

/** Read the pick when an action runs. A control that doesn't display it can skip model-list subscriptions. */
export function currentRunChoice() {
  return agentAvailability(useHostsStore.getState(), useUiStore.getState().agent, useModelPreferences.getState(),
    useProjectStore.getState().current?.project.chatModel).effective;
}

function agentAvailability(
  { hosts, customOpenaiModels, customClaudeModels, customGeminiModels }: Pick<ReturnType<typeof useHostsStore.getState>,
    "hosts" | "customOpenaiModels" | "customClaudeModels" | "customGeminiModels">,
  appModel: AgentPick,
  { hidden, shown, favorites, tuningByModel }: Pick<ReturnType<typeof useModelPreferences.getState>,
    "hidden" | "shown" | "favorites" | "tuningByModel">,
  projectModel?: AgentPick,
) {
  const pick = projectModel ?? appModel;
  const agents = onlineAgents(hosts, customOpenaiModels, customClaudeModels, customGeminiModels);
  const available = modelChoices(agents);
  const choices = visibleModelChoices(available, pick, { hidden, shown, favorites }, projectModel ? "project" : "app");
  // A project pinned to a local model must never silently send its next edit to a cloud provider.
  const selected = !projectModel ? selectVisibleModel(choices, pick, agents, favorites)
    : pick.model === undefined ? selectVisibleModel(choices.filter(m => m.agent === pick.agent), pick, agents)
    : choices.find(m => m.agent === pick.agent && m.model === pick.model);
  const same = pick.agent === selected?.agent && pick.model === selected?.model;
  const remembered = selected ? tuningByModel[selected.key] : undefined;
  const rawEffort = same ? pick.effort : remembered?.effort;
  const rawTier = selected
    ? normalizeSpeedTier(selected.agent, selected.profiles, same ? pick.serviceTier : remembered?.serviceTier)
    : undefined;
  const effective = selected ? {
    agent: selected.agent,
    model: selected.model,
    ...supportedOptions(selected.profiles, rawEffort, rawTier),
  } : null;
  const hasConfiguredHost = hosts.some(h => h.agents.some(isConfiguredAgent));
  // Every model a signed-in agent offers is listed, so one that offers none is one whose list couldn't be read.
  const missing = !!projectModel && !selected;
  const unavailableReason = missing ? PROJECT_MODEL_UNAVAILABLE
    : available.length ? "Show a model in Settings to start an edit"
    : agents.length ? "Couldn’t read the model list. Refresh models to try again."
    : hasConfiguredHost ? "The model is offline" : NO_AGENT_REASON;
  const needsSignIn = !missing && !agents.length && !hasConfiguredHost;
  return { pick, missing, agents, choices, selected, effective, none: !effective, unavailableReason, hasCatalog: available.length > 0, hasConfiguredHost, needsSignIn };
}

/** The header and Settings use the same project selection, including tuning remembered for each model. */
export function useModelSelection(scope: "app" | "project", projectHosts?: AgentHost[]) {
  const availability = useAgentAvailability(scope, projectHosts);
  const { pick, selected, choices, effective } = availability;
  const projectId = useProjectStore(s => scope === "project" ? s.current?.id : undefined);
  const saveError = useProjectStore(s => scope === "project" ? s.current?.modelSaveError : undefined);
  const tuningByModel = useModelPreferences((s) => s.tuningByModel);
  const setModelTuning = useModelPreferences((s) => s.setModelTuning);
  const setAppModel = useUiStore((s) => s.setAgent);
  const setAgent = (chatModel: AgentPick) => {
    if (!projectId) return setAppModel(chatModel);
    // The project keeps any save error visible even when the editor leaves Settings before the reply.
    void useProjectStore.getState().updateProject({ chatModel }, projectId).catch(() => {});
  };
  // Switching away and back restores this project's tuning without changing the defaults for other projects.
  const tuningKey = (key: string) => projectId ? JSON.stringify([projectId, key]) : key;
  const choose = (next: Partial<typeof pick>) => {
    const base = effective ?? pick;
    const targetAgent = next.agent ?? base.agent;
    const targetModel = "model" in next ? next.model : base.model;
    const switchingModel = targetAgent !== base.agent || targetModel !== base.model;
    const choice = choices.find(m => m.agent === targetAgent && m.model === targetModel);

    if (switchingModel) {
      // Capture the outgoing model's explicit tuning before switching away if not stored yet.
      if (selected && effective && !(tuningKey(selected.key) in tuningByModel) && (effective.effort || effective.serviceTier)) {
        setModelTuning(tuningKey(selected.key), { effort: effective.effort, serviceTier: effective.serviceTier });
      }
      const remembered = choice ? tuningByModel[tuningKey(choice.key)] ?? tuningByModel[choice.key] : undefined;
      const rawEffort = "effort" in next ? next.effort : remembered?.effort;
      const rawTier = choice
        ? normalizeSpeedTier(choice.agent, choice.profiles, "serviceTier" in next ? next.serviceTier : remembered?.serviceTier)
        : next.serviceTier;
      const resolved = supportedOptions(choice?.profiles ?? [], rawEffort, rawTier, Boolean(next.serviceTier));
      setAgent({ agent: targetAgent, model: targetModel, ...resolved });
      return;
    }

    const merged = { ...base, ...next };
    const normalizedTier = choice ? normalizeSpeedTier(choice.agent, choice.profiles, merged.serviceTier) : merged.serviceTier;
    const resolved = supportedOptions(choice?.profiles ?? [], merged.effort, normalizedTier, Boolean(next.serviceTier));
    if (choice) {
      setModelTuning(tuningKey(choice.key), { effort: resolved.effort, serviceTier: resolved.serviceTier });
    }
    setAgent({ ...merged, ...resolved });
  };
  return { ...availability, choose, saveError };
}
