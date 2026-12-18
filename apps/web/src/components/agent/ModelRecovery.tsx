import { useId, useState } from "react";
import { blockingSelectedModelIssues, inspectSelectedModels, limitSparesModel, type ModelAccessFailure, type RunChoice, type Task } from "@scarlet/shared";
import { useActiveComputer } from "../../lib/activeComputer";
import { useHostsStore } from "../../stores/hosts";
import { useProjectStore } from "../../stores/project";
import { useModelPreferences } from "../../stores/modelPicker";
import { useUiStore } from "../../stores/ui";
import { canSignIn } from "../shell/AgentSignIn";
import { useAgentAvailability } from "./useModelSelection";
import { ModelSelectorPicker, type ModelPickerSelection } from "./ModelSelectorPicker";
import { modelIssueSummary, modelSelectionKey } from "./modelWarnings";
import { isQuotaStale, minRemainingPercent, summaryBuckets } from "./subscriptionQuota";

/** A rejected one-off retry can concern a different account from the project’s model. */
export function retryModelKey({ hosts, modelSettings }: ReturnType<typeof useHostsStore.getState>, project?: RunChoice, choice?: RunChoice) {
  const key = (pick?: RunChoice) => {
    const main = pick?.agent ? { agent: pick.agent, model: pick.model } : undefined;
    return modelSelectionKey(pick, modelSettings, inspectSelectedModels({ hosts, main, settings: modelSettings }));
  };
  const separate = choice && (choice.agent !== project?.agent || choice.model !== project?.model);
  return separate ? key(project) + key(choice) : key(project);
}

/** Retry validates the current pick and any helpers this request needs, just like a new edit. */
function useRetryModels(task: Task) {
  const { agents, choices, effective, pick, missing } = useAgentAvailability("project");
  const hosts = useHostsStore(s => s.hosts);
  const settings = useHostsStore(s => s.modelSettings);
  const computer = useActiveComputer();
  const computerName = computer.remote ? computer.name : undefined;
  const inspect = (main: Pick<Task, "agent" | "model">) => inspectSelectedModels({
    hosts, main, settings: task.context.allowUnavailableHelpers ? undefined : settings, computerName,
  });
  const report = inspect(effective ?? pick);
  const issues = report.mainIssue ? [report.mainIssue] : blockingSelectedModelIssues(report);
  const checkHelpers = report.explicitHelperIssues.some(i => i.role === "hearing" || i.role === "vision");
  return { agents, choices, computer, blocked: missing || issues.length > 0,
    warning: report.hasScannedOnlineHost ? modelIssueSummary(issues, computerName) : undefined,
    canRun: (choice: Pick<Task, "agent" | "model">) => !checkHelpers || !blockingSelectedModelIssues(inspect(choice)).length };
}

/** A review repair rejected at dispatch keeps its findings. Show only what still prevents a retry. */
export function ReviewModelProblem({ task, fallback }: { task: Task; fallback: string }) {
  const text = useRetryModels(task).warning ?? fallback;
  return text ? <p className="req-say is-note is-bad">{text}</p> : null;
}

/** A one-request choice. Keep the project model, draft and the original request's recovery path intact. */
export function ModelRecovery({ task, reason, label, onRetry, onChoose }: {
  task: Task;
  reason?: ModelAccessFailure;
  onRetry(): void;
  label: "Retry" | "Resume";
  onChoose(choice: RunChoice): void;
}) {
  const id = useId();
  const [pending, setPending] = useState<ModelPickerSelection>();
  const { agents, choices, computer, blocked, canRun } = useRetryModels(task);
  const saving = useProjectStore(s => !!s.current?.savingModel);
  const retry = !blocked && <button type="button" className="simple-link req-recover" disabled={saving} onClick={onRetry}>{label}</button>;
  if (!blocked && !reason) return retry;
  const credentials = reason === "agent_not_signed_in";
  const signIn = credentials && canSignIn(task.agent);
  const alternatives = choices.filter(({ agent, model }) => {
    if (!canRun({ agent, model })) return false;
    const quota = agents.find(a => a.id === agent)?.quota;
    // Skip the failed account unless only the failed model ran out, or the provider reports a separate pool for the other one.
    if (reason && agent === task.agent && !limitSparesModel(task, model)) {
      if (credentials || !task.model || !model) return false;
      const failed = summaryBuckets(quota, { agentId: agent, model: task.model });
      const other = summaryBuckets(quota, { agentId: agent, model });
      if (!failed.length || !other.length || other.some(bucket => failed.includes(bucket))) return false;
    }
    return isQuotaStale(quota) || minRemainingPercent(quota, { agentId: agent, model }) !== 0;
  });
  return <>
    {retry}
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
