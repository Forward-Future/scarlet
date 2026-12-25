import { AGENT_LABEL, isExtraProvider, modelIdLabel, type AgentAvailability, type AgentHost, type AgentId } from "./agents.js";
import { IMAGE_GENERATORS, chooseImageGenerator, chooseListener, chooseWatcher, imageGeneratorForAgent, modelAbilities, modelInputModalities, modelHearsAudioFiles, modelWatchesVideoFiles } from "./capabilities.js";
import { REVIEW_TASK_ID, mediaModelKey, type MediaModelSetting, taskModelChoice, type TaskModelType } from "./taskModels.js";

/** Primary CLI subscription providers shown in a stable order on every computer. */
export const PRIMARY_PROVIDERS = ["claude", "codex", "gemini"] as const satisfies readonly AgentId[];

export type ProviderStatusKind = "signed_in" | "signed_out" | "not_installed" | "offline" | "invalid_key";

export interface ComputerProviderStatus {
  id: AgentId;
  label: string;
  status: ProviderStatusKind;
  installed: boolean;
  loggedIn: boolean;
  models: string[];
  modelLabels: Record<string, string>;
  defaultModel?: string;
  auth?: AgentAvailability["auth"];
  plan?: string;
  version?: string;
}

export type SelectedModelRole = "main" | "vision" | "hearing" | "imageGeneration" | "task";

export type ModelUnavailableReason =
  | "signed_out"
  | "not_installed"
  | "invalid_key"
  | "model_unavailable"
  | "host_offline"
  | "no_capable_provider";

export interface SelectedModelIssue {
  role: SelectedModelRole;
  /** Human-readable role title: "Model", "Vision", "Hearing", or the editing task's name (e.g. "Motion graphics"). */
  roleLabel: string;
  /** Task model id when role === "task". */
  taskTypeId?: string;
  /** Configured provider id when known (e.g. "gemini"). */
  agent?: AgentId;
  /** Configured model id when explicit (e.g. "gemini-4-neon"). */
  model?: string;
  /** Human-readable model/provider name (e.g. "Gemini 4 Neon" or "gemini-4-neon" or "Gemini"). */
  modelLabel: string;
  /** True when the editor explicitly selected this model/provider (rather than "auto"). */
  explicit: boolean;
  reason: ModelUnavailableReason;
  /** Plain-English explanation naming the provider, affected role/model, and computer when given. */
  message: string;
  /** Compact status badge text, e.g. "Signed out on Mac Studio" or "Not signed in". */
  shortStatus: string;
}

export interface ComputerProvidersSummary {
  /** True when at least one online host has published its scanned agents list. */
  hasScannedOnlineHost: boolean;
  providers: ComputerProviderStatus[];
  signedOutProviders: ComputerProviderStatus[];
  signedInProviders: ComputerProviderStatus[];
}

export interface SelectedModelsReport extends ComputerProvidersSummary {
  mainIssue?: SelectedModelIssue;
  /** Explicit selected models (vision, hearing, editing tasks) that cannot run right now. */
  explicitHelperIssues: SelectedModelIssue[];
  /** Automatic Vision/Hearing unavailable because a capable provider (e.g. Gemini) is signed out. */
  autoHelperWarnings: SelectedModelIssue[];
  /** Vision/Hearing issues that directly apply to the current `main` model (main can't watch/hear itself). */
  activeHelperIssues: SelectedModelIssue[];
}

export function isAgentConfiguredOnHost(agent: Pick<AgentAvailability, "id" | "installed" | "loggedIn" | "models">): boolean {
  return agent.id !== "api"
    && agent.installed
    && agent.loggedIn !== false
    && ((!isExtraProvider(agent.id) && agent.id !== "opencode") || (agent.models?.length ?? 0) > 0);
}

/** Parse a helper model setting ("gemini:gemini-4-neon" or "gemini:default") into agent + optional model. */
export function parseModelSetting(value: string | undefined): { agent: AgentId; model?: string } | undefined {
  if (!value || value === "auto" || value === "off" || value === "same") return undefined;
  const sep = value.indexOf(":");
  if (sep <= 0) return undefined;
  const rawAgent = value.slice(0, sep);
  if (!Object.hasOwn(AGENT_LABEL, rawAgent) || rawAgent === "api") return undefined;
  const rawModel = value.slice(sep + 1);
  return {
    agent: rawAgent as AgentId,
    ...(rawModel && rawModel !== "default" ? { model: rawModel } : {}),
  };
}

/** Human-readable name for a configured agent/model, consulting any host's known modelLabels first. */
export function formatSelectedModelName(
  agent: AgentId | string,
  model: string | undefined,
  hosts: readonly AgentHost[] = [],
): string {
  if (model && model !== "default") {
    for (const h of hosts) {
      for (const a of h.agents) {
        if (a.id === agent && a.modelLabels?.[model]) return a.modelLabels[model]!;
      }
    }
    return modelIdLabel(model);
  }
  return Object.hasOwn(AGENT_LABEL, agent) ? AGENT_LABEL[agent as AgentId] : agent;
}

/** Aggregate provider availability (signed in, signed out, not installed, offline) across a computer's hosts. */
export function summarizeComputerProviders(hosts: readonly AgentHost[]): ComputerProvidersSummary {
  const online = hosts.filter((h) => h.online);
  const scannedOnline = online.filter((h) => h.agents.length > 0);
  const hasScannedOnlineHost = scannedOnline.length > 0;
  const onlineAgents = scannedOnline.flatMap((h) => h.agents);
  const allAgents = hosts.flatMap((h) => h.agents);

  const seenIds = new Set<AgentId>();
  const orderedIds: AgentId[] = [];
  for (const id of PRIMARY_PROVIDERS) {
    if (allAgents.some((a) => a.id === id)) {
      seenIds.add(id);
      orderedIds.push(id);
    }
  }
  for (const a of allAgents) {
    if (a.id === "api" || seenIds.has(a.id)) continue;
    // Show extra providers only when configured, installed, or reporting an invalid key.
    if (a.installed || a.loggedIn === false || (a.models?.length ?? 0) > 0) {
      seenIds.add(a.id);
      orderedIds.push(a.id);
    }
  }

  const providers: ComputerProviderStatus[] = orderedIds.map((id) => {
    const label = AGENT_LABEL[id] ?? id;
    const on = onlineAgents.filter((a) => a.id === id);
    const any = allAgents.filter((a) => a.id === id);
    const configured = on.filter(isAgentConfiguredOnHost);

    const modelLabels: Record<string, string> = Object.create(null);
    const models: string[] = [];
    for (const a of configured) {
      for (const m of a.models ?? []) {
        if (!models.includes(m)) models.push(m);
        if (a.modelLabels?.[m]) modelLabels[m] ??= a.modelLabels[m]!;
      }
      if (a.model && a.modelLabels?.[a.model]) modelLabels[a.model] ??= a.modelLabels[a.model]!;
    }
    for (const a of any) {
      for (const [k, v] of Object.entries(a.modelLabels ?? {})) {
        if (v) modelLabels[k] ??= v;
      }
    }

    if (configured.length > 0) {
      const sample = configured[0]!;
      return {
        id,
        label,
        status: "signed_in",
        installed: true,
        loggedIn: true,
        models,
        modelLabels,
        defaultModel: configured.find((a) => a.model)?.model,
        auth: configured.find((a) => a.auth === "subscription")?.auth ?? sample.auth,
        plan: configured.find((a) => a.plan)?.plan,
        version: sample.version,
      };
    }

    const signedOut = on.find((a) => a.installed && a.loggedIn === false);
    if (signedOut) {
      return {
        id,
        label,
        status: isExtraProvider(id) ? "invalid_key" : "signed_out",
        installed: true,
        loggedIn: false,
        models: [],
        modelLabels,
        version: signedOut.version,
      };
    }

    const installedNoModels = on.find((a) => a.installed);
    if (installedNoModels && isExtraProvider(id)) {
      return {
        id,
        label,
        status: "offline",
        installed: true,
        loggedIn: installedNoModels.loggedIn !== false,
        models: [],
        modelLabels,
        version: installedNoModels.version,
      };
    }

    const notInstalled = on.find((a) => !a.installed);
    if (notInstalled) {
      return {
        id,
        label,
        status: "not_installed",
        installed: false,
        loggedIn: false,
        models: [],
        modelLabels,
      };
    }

    // No online host reported this provider; check offline hosts.
    const wasConfigured = any.some(isAgentConfiguredOnHost);
    const wasInstalled = any.some((a) => a.installed);
    return {
      id,
      label,
      status: wasConfigured ? "offline" : wasInstalled ? (isExtraProvider(id) ? "invalid_key" : "signed_out") : "not_installed",
      installed: wasInstalled,
      loggedIn: false,
      models: [],
      modelLabels,
      version: any.find((a) => a.version)?.version,
    };
  });

  return {
    hasScannedOnlineHost,
    providers,
    signedOutProviders: providers.filter((p) => p.status === "signed_out" || p.status === "invalid_key"),
    signedInProviders: providers.filter((p) => p.status === "signed_in"),
  };
}

function wherePhrase(computerName?: string): string {
  const clean = computerName?.trim();
  return clean ? ` on ${clean}` : "";
}

function shortStatusFor(reason: ModelUnavailableReason, computerName?: string): string {
  const where = wherePhrase(computerName);
  switch (reason) {
    case "signed_out": return `Signed out${where}`;
    case "invalid_key": return `Invalid key${where}`;
    case "not_installed": return `Not installed${where}`;
    case "host_offline": return `Offline${where}`;
    case "model_unavailable":
    case "no_capable_provider":
    default: return `Unavailable${where}`;
  }
}

function hostHasAgentModel(agents: readonly AgentAvailability[], agent: AgentId, model?: string): boolean {
  return agents.some((a) => {
    if (a.id !== agent || !isAgentConfiguredOnHost(a)) return false;
    if (!model) return true;
    // Matches taskQueue.ts claimInputs: when `models` is omitted, any model is accepted; when present, it must match.
    return !a.models || a.models.includes(model) || a.model === model;
  });
}

function providerReason(
  provider: ComputerProviderStatus | undefined,
  hosts: readonly AgentHost[],
): ModelUnavailableReason {
  if (!provider) return hosts.some((h) => h.online) ? "model_unavailable" : "host_offline";
  switch (provider.status) {
    case "signed_out": return "signed_out";
    case "invalid_key": return "invalid_key";
    case "not_installed": return "not_installed";
    case "offline": return "host_offline";
    case "signed_in": return "model_unavailable";
  }
}

function buildRoleMessage(
  role: SelectedModelRole,
  roleLabel: string,
  agent: AgentId | undefined,
  modelLabel: string,
  reason: ModelUnavailableReason,
  explicit: boolean,
  computerName?: string,
): string {
  const where = wherePhrase(computerName);
  const providerLabel = agent ? AGENT_LABEL[agent] : undefined;
  const modelNote = providerLabel && modelLabel.toLowerCase() !== providerLabel.toLowerCase()
    ? ` (${modelLabel})`
    : "";

  if (role === "main") {
    if (reason === "signed_out" && providerLabel) return `${providerLabel} is signed out${where}.`;
    if (reason === "invalid_key" && providerLabel) return `${providerLabel} API key isn’t valid${where}.`;
    if (reason === "not_installed" && providerLabel) return `${providerLabel} isn’t installed${where}.`;
    if (reason === "host_offline" && providerLabel) return `${providerLabel} is offline${where}.`;
    return `${modelLabel} isn’t available${where}.`;
  }

  if (!explicit) {
    if (reason === "signed_out" && providerLabel) return `${providerLabel} is signed out${where}, so ${roleLabel} isn’t available.`;
    if (reason === "invalid_key" && providerLabel) return `${providerLabel} isn’t connected${where}, so ${roleLabel} isn’t available.`;
    return `No ${roleLabel.toLowerCase()} model is signed in${where}.`;
  }

  if (reason === "signed_out" && providerLabel) return `${providerLabel} is signed out${where}, so ${roleLabel}${modelNote} can’t run.`;
  if (reason === "invalid_key" && providerLabel) return `${providerLabel} API key isn’t valid${where}, so ${roleLabel}${modelNote} can’t run.`;
  if (reason === "not_installed" && providerLabel) return `${providerLabel} isn’t installed${where}, so ${roleLabel}${modelNote} can’t run.`;
  if (reason === "host_offline" && providerLabel) return `${providerLabel} is offline${where}, so ${roleLabel}${modelNote} can’t run.`;
  return `${roleLabel} model ${modelLabel} isn’t available${where}.`;
}

/**
 * Inspect whether the selected main model, Vision, Hearing, and Editing task models can actually run
 * on the computer's scanned online host(s). Returns empty issues when no online host has finished scanning yet.
 */
export function inspectSelectedModels(params: {
  hosts: readonly AgentHost[];
  main?: { agent: AgentId; model?: string } | null;
  settings?: { listening?: MediaModelSetting; watching?: MediaModelSetting; imageGeneration?: MediaModelSetting; taskModels?: readonly TaskModelType[] } | null;
  computerName?: string;
}): SelectedModelsReport {
  const { hosts, main, settings, computerName } = params;
  const summary = summarizeComputerProviders(hosts);
  if (!summary.hasScannedOnlineHost) {
    return { ...summary, explicitHelperIssues: [], autoHelperWarnings: [], activeHelperIssues: [] };
  }

  const onlineAgents = hosts.filter((h) => h.online && h.agents.length > 0).flatMap((h) => h.agents);
  const byId = new Map(summary.providers.map((p) => [p.id, p]));

  let mainIssue: SelectedModelIssue | undefined;
  if (main && main.agent !== "api") {
    if (!hostHasAgentModel(onlineAgents, main.agent, main.model)) {
      const provider = byId.get(main.agent);
      const reason = providerReason(provider, hosts);
      const modelLabel = formatSelectedModelName(main.agent, main.model, hosts);
      mainIssue = {
        role: "main",
        roleLabel: "Model",
        agent: main.agent,
        ...(main.model && { model: main.model }),
        modelLabel,
        explicit: true,
        reason,
        message: buildRoleMessage("main", "Model", main.agent, modelLabel, reason, true, computerName),
        shortStatus: shortStatusFor(reason, computerName),
      };
    }
  }

  const own = main ? modelAbilities(main.agent, main.model, modelInputModalities(onlineAgents, main.agent, main.model)) : undefined;
  const mainNeedsVision = !own || !own.video;
  const mainNeedsHearing = !own || !own.audio;

  const explicitHelperIssues: SelectedModelIssue[] = [];
  const autoHelperWarnings: SelectedModelIssue[] = [];
  const activeHelperIssues: SelectedModelIssue[] = [];

  const checkMediaHelper = (
    role: "vision" | "hearing" | "imageGeneration",
    roleLabel: "Vision" | "Hearing" | "Image generation",
    setting: MediaModelSetting | undefined,
    neededByMain: boolean,
  ) => {
    const val = mediaModelKey(setting ?? "auto");
    if (val === "off") return;
    const chosen = role === "vision"
      ? chooseWatcher(onlineAgents, val)
      : role === "hearing"
      ? chooseListener(onlineAgents, val)
      : chooseImageGenerator(onlineAgents, val);
    if (chosen) return;

    const parsed = parseModelSetting(val);
    if (parsed) {
      const provider = byId.get(parsed.agent);
      const reason = providerReason(provider, hosts);
      const generator = role === "imageGeneration" ? imageGeneratorForAgent(parsed.agent) : undefined;
      const modelLabel = generator?.label ?? formatSelectedModelName(parsed.agent, parsed.model, hosts);
      const issue: SelectedModelIssue = {
        role,
        roleLabel,
        agent: parsed.agent,
        ...(parsed.model && { model: parsed.model }),
        modelLabel,
        explicit: true,
        reason,
        message: buildRoleMessage(role, roleLabel, parsed.agent, modelLabel, reason, true, computerName),
        shortStatus: shortStatusFor(reason, computerName),
      };
      explicitHelperIssues.push(issue);
      if (neededByMain) activeHelperIssues.push(issue);
      return;
    }

    // Automatic mode ("auto"): flag as a warning when a capable provider is signed out on this computer.
    // Automatic image generation prefers the generators in their listed order, so it names the first signed out.
    const signedOutCapable = role === "imageGeneration"
      ? IMAGE_GENERATORS.map(g => summary.signedOutProviders.find(p => p.id === g.agent)).find(p => p !== undefined)
      : summary.signedOutProviders.find((p) =>
        role === "vision" ? modelWatchesVideoFiles(p.id, undefined) : modelHearsAudioFiles(p.id, undefined),
      );
    if (signedOutCapable) {
      const reason: ModelUnavailableReason = signedOutCapable.status === "invalid_key" ? "invalid_key" : "signed_out";
      const issue: SelectedModelIssue = {
        role,
        roleLabel,
        agent: signedOutCapable.id,
        modelLabel: signedOutCapable.label,
        explicit: false,
        reason,
        message: buildRoleMessage(role, roleLabel, signedOutCapable.id, signedOutCapable.label, reason, false, computerName),
        shortStatus: shortStatusFor(reason, computerName),
      };
      autoHelperWarnings.push(issue);
      if (neededByMain) activeHelperIssues.push(issue);
    }
  };

  if (settings) {
    checkMediaHelper("vision", "Vision", settings.watching, mainNeedsVision);
    checkMediaHelper("hearing", "Hearing", settings.listening, mainNeedsHearing);
    if (settings.imageGeneration !== undefined) {
      checkMediaHelper("imageGeneration", "Image generation", settings.imageGeneration, false);
    }

    for (const type of settings.taskModels ?? []) {
      // The automatic review has its own fallback and reports it at review time.
      if (type.id === REVIEW_TASK_ID) continue;
      const choice = taskModelChoice(type);
      if (!choice) continue;
      if (!Object.hasOwn(AGENT_LABEL, choice.agent) || choice.agent === "api") continue;
      const agent = choice.agent as AgentId;
      // Skip if identical to the main model (already covered by mainIssue if unavailable).
      if (main && main.agent === agent && (main.model ?? "") === (choice.model ?? "")) continue;
      if (hostHasAgentModel(onlineAgents, agent, choice.model)) continue;
      const provider = byId.get(agent);
      const reason = providerReason(provider, hosts);
      const modelLabel = formatSelectedModelName(agent, choice.model, hosts);
      explicitHelperIssues.push({
        role: "task",
        roleLabel: type.name,
        taskTypeId: type.id,
        agent,
        ...(choice.model && { model: choice.model }),
        modelLabel,
        explicit: true,
        reason,
        message: buildRoleMessage("task", type.name, agent, modelLabel, reason, true, computerName),
        shortStatus: shortStatusFor(reason, computerName),
      });
    }
  }

  return {
    ...summary,
    ...(mainIssue && { mainIssue }),
    explicitHelperIssues,
    autoHelperWarnings,
    activeHelperIssues,
  };
}

/** Issues that must block silent submission unless the editor consciously chooses to proceed without helpers. */
export function blockingSelectedModelIssues(report: SelectedModelsReport): SelectedModelIssue[] {
  const out: SelectedModelIssue[] = [];
  if (report.mainIssue) out.push(report.mainIssue);
  for (const issue of report.activeHelperIssues) {
    if (issue.explicit) out.push(issue);
  }
  return out;
}

/** Compact plain-English summary of a computer's providers for info popovers and connection rows. */
export function formatComputerProvidersLine(providers: readonly ComputerProviderStatus[]): {
  signedInText: string;
  signedOutText: string;
  hasWarning: boolean;
} {
  const signedIn = providers.filter((p) => p.status === "signed_in").map((p) => p.label);
  const signedOut = providers.filter((p) => p.status === "signed_out" || p.status === "invalid_key");
  const signedInText = signedIn.join(", ");
  const signedOutText = signedOut.length
    ? signedOut.map((p) => `${p.label} ${p.status === "invalid_key" ? "invalid key" : "signed out"}`).join(", ")
    : "";
  return {
    signedInText,
    signedOutText,
    hasWarning: signedOut.length > 0 || (providers.length > 0 && signedIn.length === 0),
  };
}
