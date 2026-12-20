import { AGENT_LABEL, ScarletApiError, type inspectSelectedModels, type RunChoice, type SelectedModelIssue, type SelectedModelsReport } from "@scarlet/shared";

/** Helpers the selected model needs, plus tasks that have their own model regardless of the selection. */
export function relevantModelIssues(report: SelectedModelsReport) {
  return [...report.activeHelperIssues, ...report.explicitHelperIssues.filter(i => i.role === "task" || i.role === "imageGeneration")];
}

function list(names: string[], join: "and" | "or") {
  return names.length < 2 ? names[0] : `${names.slice(0, -1).join(", ")} ${join} ${names.at(-1)}`;
}

/** One explanation per unavailable model or account, including every affected use. */
export function modelIssueSummary(issues: readonly SelectedModelIssue[], computerName?: string): string {
  const groups = new Map<string, SelectedModelIssue[]>();
  for (const issue of issues) {
    const key = JSON.stringify([issue.reason, issue.agent, issue.reason === "model_unavailable" ? issue.model ?? issue.modelLabel : undefined]);
    const group = groups.get(key);
    if (group) group.push(issue);
    else groups.set(key, [issue]);
  }
  const where = computerName ? ` on ${computerName}` : "";
  return [...groups.values()].map(group => {
    const first = group[0]!;
    const roles = [...new Set(group.map(i => i.role === "main" ? "editing" : i.roleLabel))];
    if (first.reason === "model_unavailable" && roles.length > 1) {
      return `${first.modelLabel} isn’t available for ${list(roles, "or")}${where}.`;
    }
    if (group.length > 1 && first.agent && Object.hasOwn(AGENT_LABEL, first.agent)) {
      const provider = AGENT_LABEL[first.agent];
      const reason = first.reason === "signed_out" ? "is signed out" : first.reason === "invalid_key" ? "has an invalid API key"
        : first.reason === "not_installed" ? "isn’t installed" : first.reason === "host_offline" ? "is offline" : undefined;
      if (reason) {
        const work = list(roles, "and")!;
        const verb = group.some(i => i.explicit) ? "can’t run" : roles.length > 1 ? "aren’t available" : "isn’t available";
        return `${provider} ${reason}${where}. ${work[0]!.toUpperCase()}${work.slice(1)} ${verb}.`;
      }
    }
    return first.message;
  }).join(" ");
}

/** Tie a refused send or retry to the model and media settings that were in effect when it was sent. */
export function modelSelectionKey(
  choice: RunChoice | null | undefined,
  settings: Parameters<typeof inspectSelectedModels>[0]["settings"],
  report: SelectedModelsReport,
) {
  return JSON.stringify([choice?.agent, choice?.model, settings?.watching, settings?.listening, report.mainIssue?.reason,
    report.activeHelperIssues.map(i => [i.role, i.agent, i.model, i.reason])]);
}

/** A send or retry can reach the computer before its latest model status reaches the window. */
export function modelRequestError(error: unknown): string | undefined {
  if (!(error instanceof ScarletApiError) || error.code !== "selected_model_unavailable") return;
  const details = error.details;
  if (!details || typeof details !== "object" || !("issues" in details) || !Array.isArray(details.issues)) return error.message;
  const computer = "computerName" in details && typeof details.computerName === "string" ? details.computerName : undefined;
  const issues = details.issues.filter(i => i && typeof i.message === "string" && typeof i.modelLabel === "string"
    && typeof i.roleLabel === "string" && i.roleLabel && typeof i.reason === "string");
  return modelIssueSummary(issues, computer) || error.message;
}
