import { useState } from "react";
import { errorMessage } from "../../lib/client";
import { saveSettings } from "../../lib/settingsSaves";
import { Link } from "react-router-dom";
import { AGENT_LABEL, onlineAgents, useHostsStore } from "../../stores/hosts";
import { hiddenModelChoices, modelChoices, newProjectModel, useModelPreferences } from "../../stores/modelPicker";
import { useUiStore } from "../../stores/ui";
import { ModelSelectorPicker } from "../agent/ModelSelectorPicker";
import { InlineError, Loading } from "../ui/primitives";

// A quiet link, bright enough to tell from the muted sentence it ends.
const SIGN_IN_LINK = "font-medium text-fg underline decoration-transparent underline-offset-[3px] transition-colors hover:decoration-dim whitespace-nowrap";

/** The way to where sign-in is managed. */
export function ManageSignIn() {
  return <Link to="/settings#accounts" className={SIGN_IN_LINK}>Manage sign-in</Link>;
}

/** The model each new project starts with. A project's own model is picked above its chat, never here. */
export function DefaultModelSettings() {
  const { hosts, customOpenaiModels, customClaudeModels, customGeminiModels, status, error } = useHostsStore();
  const prefs = useModelPreferences();
  const [saveError, setSaveError] = useState<string>();
  const appModel = useUiStore(s => s.agent);
  const agents = onlineAgents(hosts, customOpenaiModels, customClaudeModels, customGeminiModels);
  const choices = modelChoices(agents);
  const hidden = hiddenModelChoices(prefs, choices);
  const selectable = choices.filter(m => !hidden.has(m));
  const starting = newProjectModel(appModel, agents, prefs);
  const choice = starting && choices.find(m => m.agent === starting.agent && m.model === starting.model);
  const missing = starting && (!choice || hidden.has(choice)) && status !== "loading" ? {
    agent: starting.agent,
    model: starting.model,
    name: choice?.label ?? starting.model ?? AGENT_LABEL[starting.agent],
    status: choice ? "hidden" : "offline",
  } : undefined;
  return (
    <section id="default-model" className="card p-5">
      {(starting || selectable.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1 basis-60">
            <label className="text-[13px] font-medium text-fg" htmlFor="default-project-model">Default model for new projects</label>
            <p className="mt-0.5 text-description text-muted">Each project keeps its own, picked above its chat</p>
          </div>
          <div className="task-model-pick w-60 max-w-full">
            <ModelSelectorPicker
              id="default-project-model"
              label="Default model for new projects"
              value={starting ? `${starting.agent}:${starting.model ?? ""}` : ""}
              effort={starting?.effort}
              serviceTier={starting?.serviceTier}
              allowReselect={!prefs.defaultProjectModel}
              choices={selectable}
              agents={agents}
              missing={missing}
              emptyMessage="Show a model in Providers to choose it here."
              onChange={({ model, effort, serviceTier }) => {
                const picked = selectable.find(m => m.key === model);
                if (!picked) return;
                const defaultProjectModel = {
                  agent: picked.agent,
                  ...(picked.model !== undefined ? { model: picked.model } : {}),
                  ...(effort ? { effort } : {}),
                  ...(serviceTier ? { serviceTier } : {}),
                };
                prefs.setDefaultProjectModel(defaultProjectModel);
                setSaveError(undefined);
                void saveSettings({ defaultProjectModel }).catch(err => {
                  if (useModelPreferences.getState().defaultProjectModel === defaultProjectModel) {
                    setSaveError(errorMessage(err));
                    void useHostsStore.getState().loadModelSettings();
                  }
                });
              }}
            />
          </div>
        </div>
      )}
      {!choices.length && (status === "loading" ? <Loading label="Reading models…" />
        // Every model a signed-in agent offers is listed, so none at all means its list couldn't be read.
        : <p className="text-[13px] text-muted [&:not(:first-child)]:mt-3">{agents.length ? "Couldn’t read the model list. Refresh models in Providers to try again."
          : "Models appear when Claude Code, Codex or Gemini is online."} <ManageSignIn /></p>)}
      <InlineError>{saveError ?? error}</InlineError>
    </section>
  );
}
