import { useId, useState } from "react";
import type { ModelAccessFailure, RunChoice, Task } from "@scarlet/shared";
import { useActiveComputer } from "../../lib/activeComputer";
import { useModelPreferences } from "../../stores/modelPicker";
import { useUiStore } from "../../stores/ui";
import { canSignIn } from "../shell/AgentSignIn";
import { useAgentAvailability } from "./AgentChip";
import { ModelSelectorPicker, type ModelPickerSelection } from "./ModelSelectorPicker";
import { isQuotaStale, minRemainingPercent, summaryBuckets } from "./subscriptionQuota";

/** A one-request choice. Keep the project model, draft and the original request's recovery path intact. */
export function ModelRecovery({ task, reason, label, onChoose }: {
  task: Task;
  reason: ModelAccessFailure;
  label: "Retry" | "Resume";
  onChoose(choice: RunChoice): void;
}) {
  const id = useId();
  const [pending, setPending] = useState<ModelPickerSelection>();
  const computer = useActiveComputer();
  const { agents, choices } = useAgentAvailability("project");
  const credentials = reason === "agent_not_signed_in";
  const signIn = credentials && canSignIn(task.agent);
  const alternatives = choices.filter(({ agent, model }) => {
    const quota = agents.find(a => a.id === agent)?.quota;
    // Skip the failed account unless the provider reports a separate pool for the other model.
    if (agent === task.agent) {
      if (credentials || !task.model || !model) return false;
      const failed = summaryBuckets(quota, { agentId: agent, model: task.model });
      const other = summaryBuckets(quota, { agentId: agent, model });
      if (!failed.length || !other.length || other.some(bucket => failed.includes(bucket))) return false;
    }
    return isQuotaStale(quota) || minRemainingPercent(quota, { agentId: agent, model }) !== 0;
  });
  return <>
    {(credentials || !alternatives.length) && (computer.remote
      ? <span className="text-warn whitespace-normal">{signIn ? "Sign in" : "Check settings"} on {computer.name}</span>
      : <button type="button" className="simple-link req-recover"
          title={signIn ? "Manage sign-in for your model" : "Manage models and provider settings"}
          onClick={() => useUiStore.getState().setAgentSetupOpen(signIn ? true : "models")}>
          {signIn ? "Sign in" : "Manage models"}
        </button>)}
    {alternatives.length > 0 && <ModelSelectorPicker id={id} label={`${label} with another model`}
      value={pending?.model ?? ""} effort={pending?.effort} serviceTier={pending?.serviceTier}
      actionClassName="simple-link req-recover" triggerLabel={`${label} with…`}
      triggerTitle={`${label} just this request with another model`} choices={alternatives}
      agents={agents.filter(a => alternatives.some(m => m.agent === a.id))}
      onChange={next => {
        if (pending?.model === next.model) return setPending(next);
        const { tuningByModel } = useModelPreferences.getState();
        const saved = tuningByModel[JSON.stringify([task.projectId, next.model])] ?? tuningByModel[next.model];
        setPending({ model: next.model, ...saved });
      }}
      confirmLabel={label}
      onConfirm={({ model, effort, serviceTier }) => {
        const choice = alternatives.find(m => m.key === model);
        if (choice) onChoose({ agent: choice.agent, model: choice.model, effort, serviceTier });
      }} />}
  </>;
}
