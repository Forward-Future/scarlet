import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isComposing } from "../../lib/hotkeys";
import { Link, useMatch } from "react-router-dom";
import type { RunChoice, Task } from "@scarlet/shared";
import { errorMessage } from "../../lib/requestError";
import { useProjectStore } from "../../stores/project";
import { computerApi } from "../../lib/computerApi";
import { isDesktop, type AgentPick, type HostStatus } from "../../lib/desktop";
import { AGENT_LABEL, isConfiguredAgent, onlineAgents, useHostsStore } from "../../stores/hosts";
import { isChoiceHidden, modelChoices, OPT_IN_PROVIDERS, selectVisibleModel, useModelPreferences, type ModelChoice } from "../../stores/modelPicker";
import { ProviderIcon, type ModelScope } from "./ModelProviders";
import { ModelRefreshButton, ModelRefreshFeedback, useModelRefresh } from "./ModelRefresh";
import { helperModelsLine, ModelRow, ModelScopeBar, ModelSearch, scopeModels } from "./ModelSelectorParts";
import { QuotaDetails } from "./QuotaDetails";
import { moveSelectorFocus, placeModelSelector } from "./modelSelectorLayout";
import { EffortDial, GaugeIcon, TuneDrawer, TuneSummaryButton } from "./ModelControls";
import { describeModelOptions, effortLevel, normalizeSpeedTier, optionLabel, supportedOptions } from "./modelOptions";
import {
  LOW_QUOTA_THRESHOLD, formatPercent, formatQuotaTooltip, isQuotaStale, isSubscriptionProvider, isThirdPartyGeminiModel, minRemainingPercent, providerShortName, type QuotaAgent,
} from "./subscriptionQuota";
import { useUiStore } from "../../stores/ui";
import { AgentSignIn, AgentUpdate, canSignIn, useLocalHost } from "../shell/AgentSignIn";
import { Icon } from "../ui/primitives";
import { MENU_ITEM_CLASS } from "../shell/WorkspaceNavigation";

export const PROJECT_MODEL_UNAVAILABLE = "This project’s model is unavailable. Choose another model or use the app default.";
export const NO_AGENT_REASON = "Sign in with Claude, ChatGPT or Google to let Scarlet edit";

/** True when `choice` picks a different model, effort, or speed tier than `task` is currently set to run with. */
export function runChoiceDiffers(task: Pick<Task, "agent" | "model" | "effort" | "fast" | "serviceTier">, choice: RunChoice): boolean {
  if (!choice.agent) return false;
  const tier = choice.serviceTier ?? (choice.fast ? "fast" : undefined);
  const taskTier = task.serviceTier ?? (task.fast ? "fast" : undefined);
  return choice.agent !== task.agent || choice.model !== task.model || choice.effort !== task.effort || tier !== taskTier;
}

/**
 * The model choice Resume editing sends: the one picked now when any paused request would run on something else.
 * Resume picks up every paused request in the project, so each is compared, not only the one whose band was pressed.
 */
export function resumeRunChoice(tasks: readonly Pick<Task, "state" | "resumesAfterProjectStop" | "startedAt" | "agent" | "model" | "effort" | "fast" | "serviceTier">[],
  choice: RunChoice | null | undefined): RunChoice | undefined {
  return choice && tasks.some(t => t.state === "queued" && t.resumesAfterProjectStop && !t.startedAt && runChoiceDiffers(t, choice)) ? choice : undefined;
}

/** Which agent, model, effort and speed the next instruction goes to, resolved against what is online. */
export function useAgentAvailability(scope: "app" | "project" = "app") {
  const hosts = useHostsStore((s) => s.hosts);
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
  // The model already picked stays listed though it is off its provider's recommended ones, as a task's does in Settings,
  // so the next request goes to it and not to another model. One the editor hid themselves is hidden, and so is one of a
  // provider whose models are all opt-in, where taking a model off the list is how it is hidden.
  const picked = (m: ModelChoice) => m.agent === pick.agent && m.model === pick.model && !hidden.includes(m.key) && !OPT_IN_PROVIDERS.includes(m.agent);
  const choices = available.filter((m) => !isChoiceHidden({ hidden, shown, favorites }, m, available) || picked(m));
  // A project pinned to a local model must never silently send its next edit to a cloud provider.
  const selected = !projectModel ? selectVisibleModel(choices, pick, agents)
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
  return { pick, projectModel, missing, agents, choices, selected, effective, none: !effective, unavailableReason, hasCatalog: available.length > 0, hasConfiguredHost };
}

/** A grid, so that why a sign-in failed, which AgentSignIn draws after its button, is a row under the name and the button. */
function SignInRows({ agents }: { agents: HostStatus["agents"] }) {
  return agents.map((a) => (
    <div key={a.id} className="px-3 py-2 grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-1 border-t border-line/60">
      <span className="text-[13px] text-muted whitespace-nowrap">{AGENT_LABEL[a.id]}</span>
      <AgentSignIn agent={a} compact />
    </div>
  ));
}

/**
 * Scarlet is still finding its models: the list of hosts hasn't arrived, this computer's host hasn't said what is
 * installed, or it hasn't reached the engine yet. That passes by itself, so nothing is marked for it.
 */
function stillConnecting(hostsReady: boolean, localHost: HostStatus | null) {
  return !hostsReady || (isDesktop() && !localHost?.agents.length) || (!!localHost && !localHost.connected && !localHost.error);
}

/** Nothing is signed in and nothing is on its way: the editor has a model to set up. An empty or offline catalog doesn't establish that. */
function setupNeeded(hostsReady: boolean, localHost: HostStatus | null, hasConfiguredHost: boolean) {
  const checkingLocalAgents = isDesktop() && !localHost?.agents.length;
  return hostsReady && !checkingLocalAgents && !hasConfiguredHost && !localHost?.agents.some(isConfiguredAgent);
}

/** What the message box says to a message sent while the model button reads "Connecting…". */
export const CONNECTING_REASON = "Still connecting. Try again in a moment.";

/** True while the model button reads "Connecting…": no model is online yet and Scarlet is still finding them. */
export function useModelsConnecting({ agents, hasConfiguredHost }: Pick<ReturnType<typeof useAgentAvailability>, "agents" | "hasConfiguredHost">) {
  const hostsReady = useHostsStore(s => s.status === "ready");
  const localHost = useLocalHost();
  return !agents.length && !setupNeeded(hostsReady, localHost, hasConfiguredHost) && stillConnecting(hostsReady, localHost);
}

/**
 * The selected model and effort, with model settings and local sign-in in the menu.
 * `variant="header"` draws it as a quiet header button that marks itself when no model is ready.
 * `variant="menu"` draws it as a row of a menu: "Model", then the one in use, opening the selector beside the row.
 */
export function AgentChip({ direction = "up", threadInput, variant = "chip", modelScope = "app" }: {
  direction?: "up" | "down"; threadInput?: "reply" | "answer"; variant?: "chip" | "menu" | "header" | "icon";
  modelScope?: "app" | "project";
}) {
  const inProject = !!useMatch("/p/:id/*");
  const setSetupOpen = useUiStore((s) => s.setAgentSetupOpen);
  const { pick, projectModel, missing, agents, choices, selected, effective, none, unavailableReason, hasCatalog, hasConfiguredHost } = useAgentAvailability(modelScope);
  const projectId = useProjectStore(s => modelScope === "project" ? s.current?.id : undefined);
  const [saveError, setSaveError] = useState("");
  const lastSave = useRef(0);
  useEffect(() => {
    lastSave.current++;
    setSaveError("");
  }, [projectId]);
  const hostsReady = useHostsStore(s => s.status === "ready");
  const refreshingQuota = useHostsStore((s) => s.refreshingQuota);
  const refreshQuota = useHostsStore((s) => s.refreshQuota);
  const favorites = useModelPreferences((s) => s.favorites);
  const tuningByModel = useModelPreferences((s) => s.tuningByModel);
  const setModelTuning = useModelPreferences((s) => s.setModelTuning);
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [gearOpen, setGearOpen] = useState(false);
  const [drawer, setDrawer] = useState<"none" | "tune" | "quota">("none");
  const setAppModel = useUiStore((s) => s.setAgent);
  const localHost = useLocalHost();
  const modelRefresh = useModelRefresh();
  const [open, setOpen] = useState(false);
  // Hearing and Vision choices for the quiet footer line when the selected main model can't hear or watch video.
  const [helperSettings, setHelperSettings] = useState<{ listening?: string; watching?: string }>({});
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void computerApi().settings?.().then(r => {
      if (active && r?.settings) setHelperSettings({ listening: r.settings.listening, watching: r.settings.watching });
    }).catch(() => {});
    return () => { active = false; };
  }, [open]);

  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const gearButton = useRef<HTMLButtonElement>(null);
  const gearMenu = useRef<HTMLDivElement>(null);
  const [scope, setScope] = useState<ModelScope>();
  const providers = agents.filter(a => choices.some(m => m.agent === a.id)).map(a => a.id);
  const active: ModelScope = scope === "all" || scope === "favorites"
    ? scope
    : providers.find(id => id === scope) ?? providers[0] ?? "all";

  useLayoutEffect(() => {
    if (!open || !panel.current || !trigger.current) return;
    const menu = panel.current;
    const anchor = trigger.current;
    const place = () => placeModelSelector(menu, anchor, direction, variant === "menu");
    place();
    (searchField.current ?? menu).focus();
    const observer = new ResizeObserver(place);
    observer.observe(menu);
    observer.observe(anchor);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, direction, variant]);

  useLayoutEffect(() => {
    if (!open || !panel.current || !trigger.current) return;
    // With just one or two models, make room for the settings menu inside the scrolling panel.
    const gear = gearMenu.current;
    panel.current.style.minHeight = gear ? `${gear.offsetTop + gear.offsetHeight + 8}px` : "";
    placeModelSelector(panel.current, trigger.current, direction, variant === "menu");
  }, [open, drawer, gearOpen, direction, variant]);

  useEffect(() => {
    if (open && searchOpen) searchField.current?.focus();
  }, [open, searchOpen]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!ref.current?.contains(target)) {
        setOpen(false);
        return;
      }
      if (gearOpen && !gearMenu.current?.contains(target) && !gearButton.current?.contains(target)) {
        setGearOpen(false);
      }
    };
    // Esc closes layered menus first (gear -> search -> picker) and nothing behind the picker:
    // left to go on, the same press also cancels the dialog the picker sits in, such as a note.
    const esc = (e: KeyboardEvent) => {
      // While an input method composes in the search, Esc is its own.
      if (e.key !== "Escape" || isComposing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (gearOpen) {
        setGearOpen(false);
        gearButton.current?.focus();
      } else if (searchOpen) {
        setSearch("");
        setSearchOpen(false);
        panel.current?.focus();
      } else {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", esc);
    };
  }, [open, gearOpen, searchOpen]);

  // Installed on this computer but not signed in yet: offer the one-click sign-in.
  const needsSignIn = (localHost?.agents ?? []).filter((a) => a.installed && canSignIn(a.id) && a.loggedIn === false && !agents.some((x) => x.id === a.id));

  // A newer Claude Code, Codex or Gemini the app can update in place: the header's button carries the amber dot and the
  // selector offers the update, as Settings does.
  const updates = (localHost?.agents ?? []).filter((a) => a.installed && a.latestVersion && canSignIn(a.id));
  const updateNote = updates.length ? `A newer ${updates.map((a) => AGENT_LABEL[a.id]).join(" and ")} is available` : undefined;
  const updateRows = updates.map((a) => (
    <div key={a.id} className="px-3 py-2 grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-1 border-t border-line/60" data-agent-update={a.id}>
      <span className="flex min-w-0 items-center gap-2 text-[13px] text-muted"><span className="truncate">{AGENT_LABEL[a.id]}</span><span className="menu-dot" aria-hidden /></span>
      <AgentUpdate agent={a} compact />
    </div>
  ));

  const needsSetup = setupNeeded(hostsReady, localHost, hasConfiguredHost);
  const inMenu = variant === "menu";
  const inHeader = variant === "header";
  const iconOnly = variant === "icon";
  const emptyCatalog = agents.length > 0 && !hasCatalog && !missing;
  if (!open && !iconOnly && !missing && !agents.length && !needsSetup) {
    // The menu row and header button stay and say why no request can run. Still connecting needs nothing from the editor.
    // A host that was signed in and is offline does: the control carries the amber mark and opens sign-in, which says why.
    const connecting = stillConnecting(hostsReady, localHost);
    if (inMenu) return <button type="button" role="menuitem" className={`${MENU_ITEM_CLASS} text-fg`} onClick={() => setSetupOpen(true)}>
      <EffortDial level={0} />Model<span className="menu-value">{connecting ? "Connecting…" : "Offline"}</span>{!connecting && <span className="menu-dot" aria-hidden />}</button>;
    if (inHeader) {
      const warning = connecting ? undefined : "No model is ready";
      return <button type="button" className={`btn-quiet simple-model${warning ? " needs-you" : ""}`} aria-haspopup="dialog"
        aria-description={warning} title={warning ?? "Connecting to model"} onClick={() => setSetupOpen(true)}>
        <span className="truncate">{connecting ? "Connecting…" : "Offline"}</span>
        {warning && <span className="menu-dot" role="img" aria-label={warning} />}
      </button>;
    }
    return threadInput ? <button type="button" className="btn-quiet" onClick={() => setSetupOpen("models")}>Models</button> : null;
  }

  if (!open && !iconOnly && !missing && none && !emptyCatalog && (inProject || inHeader)) {
    const setUp = agents.length ? "Choose visible models" : "Set up a model";
    return inMenu
      ? <button type="button" role="menuitem" className={`${MENU_ITEM_CLASS} text-fg`} onClick={() => setSetupOpen(agents.length ? "models" : true)}>
        <EffortDial level={0} />{setUp}<span className="menu-dot" aria-hidden /></button>
      : inHeader
        ? <button type="button" className="btn-quiet simple-model needs-you" aria-haspopup="dialog"
          aria-description={unavailableReason} title={unavailableReason} onClick={() => setSetupOpen(agents.length ? "models" : true)}>
          <span className="truncate">{setUp}</span>
          <span className="menu-dot" role="img" aria-label="No model is ready" />
        </button>
      : <button type="button" className="btn-quiet" onClick={() => setSetupOpen(agents.length ? "models" : true)}>{setUp}</button>;
  }
  if (!open && !iconOnly && !missing && none && !emptyCatalog && (agents.length || !needsSignIn.length)) {
    return (
      <Link to={agents.length ? "/settings#models" : "/settings#hosts"} className="inline-flex items-center gap-1.5 rounded-full border border-warn/40 px-3 py-1.5 text-[12px] text-warn hover:bg-warn/10" title={unavailableReason}>
        <span className="size-1.5 rounded-full bg-warn" /> {agents.length ? "Choose visible models" : isDesktop() ? "Set up a model" : "No model is ready"}
      </Link>
    );
  }

  const saveProjectModel = (chatModel: AgentPick | null) => {
    if (!projectId) return;
    const attempt = ++lastSave.current;
    setSaveError("");
    void useProjectStore.getState().updateProject({ chatModel }, projectId).catch(error => {
      if (lastSave.current === attempt) setSaveError(`Couldn’t save this project’s model. ${errorMessage(error)}`);
    });
  };
  const setAgent = projectId ? saveProjectModel : setAppModel;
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
  const {
    efforts,
    speedOptions,
    dialEffort,
    effortSummary,
    effortTitle,
    hasOptions,
    activeSpeedId,
    speed,
    speedSummary,
  } = describeModelOptions(selected, effective);
  const label = selected?.name ?? (missing ? "Choose model" : emptyCatalog ? "Refresh models" : "Sign in to start");
  const details = effective ? `${providerShortName(effective.agent)} · ${label}. ${effortTitle}${speed ? `, speed: ${optionLabel(speed)}` : ""}` : label;

  // Subscription quota (strictly omitted for API-key providers).
  const subscriptionAgents = agents.filter(isSubscriptionProvider);
  const quotaProviders = subscriptionAgents.filter((a): a is QuotaAgent => Boolean(a.quota));
  const activeQuotaProvider = quotaProviders.find((a) => a.id === selected?.agent)
    ?? quotaProviders.reduce<QuotaAgent | undefined>((lowest, cur) => {
      const curMin = minRemainingPercent(cur.quota, { agentId: cur.id }) ?? 100;
      const lowMin = lowest ? (minRemainingPercent(lowest.quota, { agentId: lowest.id }) ?? 100) : Infinity;
      return curMin < lowMin ? cur : lowest;
    }, undefined);
  const activeQuotaScope = activeQuotaProvider
    ? { agentId: activeQuotaProvider.id, model: activeQuotaProvider.id === selected?.agent ? selected?.model : undefined }
    : undefined;
  const activeQuotaMin = minRemainingPercent(activeQuotaProvider?.quota, activeQuotaScope);
  const activeQuotaLow = activeQuotaMin !== undefined && activeQuotaMin < LOW_QUOTA_THRESHOLD;
  const activeQuotaLabel = activeQuotaProvider
    ? activeQuotaProvider.id === "gemini" && isThirdPartyGeminiModel(activeQuotaScope?.model)
      ? "Claude/GPT"
      : providerShortName(activeQuotaProvider.id)
    : "Subscription quota";
  const activeQuotaTitle = activeQuotaProvider
    ? formatQuotaTooltip(activeQuotaLabel, activeQuotaProvider.quota, activeQuotaScope)
    : "Subscription quota";
  const quotaPillText = activeQuotaProvider?.quota.unlimited && !activeQuotaProvider.quota.buckets.length
    ? "∞"
    : activeQuotaMin !== undefined
      ? formatPercent(activeQuotaMin)
      : undefined;
  const hasDock = Boolean((effective && hasOptions) || quotaProviders.length > 0);

  const { query, scoped, favRows, otherRows, multiProvider } = scopeModels(choices, favorites, search, active);
  const selectedInView = Boolean(selected && scoped.some((m) => m.key === selected.key));

  const warning = saveError || (missing ? unavailableReason : undefined);
  const triggerTip = iconOnly || inHeader
    ? selected ? `Model: ${details}` : iconOnly ? "Choose model" : undefined
    : selected ? effortTitle : undefined;
  const renderModelRow = (m: (typeof choices)[number]) => (
    <ModelRow key={m.key} choice={m} selected={selected?.key === m.key} multiProvider={multiProvider} onPick={() => choose({ agent: m.agent, model: m.model })} />
  );

  return (
    <div ref={ref} className="relative min-w-0 max-w-full">
      <button
        type="button"
        ref={trigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={iconOnly ? "Choose model" : emptyCatalog ? "Refresh models" : `Model: ${details}. Change model, effort or speed`}
        aria-description={warning ?? (iconOnly && selected ? details : inHeader && emptyCatalog ? unavailableReason : inHeader ? updateNote : undefined)}
        title={warning ?? (emptyCatalog && !iconOnly ? unavailableReason : triggerTip)}
        onClick={() => {
          if (!open) {
            setScope(selected?.agent ?? "all");
            setSearch("");
            setSearchOpen(false);
            setGearOpen(false);
            setDrawer("none");
            modelRefresh.clear();
            if (emptyCatalog && !iconOnly) void modelRefresh.refresh();
            // Stale-while-revalidate: trigger a non-blocking background quota check when missing, >60s old, or past reset.
            if (subscriptionAgents.length > 0) {
              const now = Date.now();
              if (subscriptionAgents.some((a) => isQuotaStale(a.quota, now))) {
                void refreshQuota({ force: false });
              }
            }
          }
          setOpen(!open);
        }}
        {...(inMenu && { role: "menuitem" })}
        className={inMenu ? `${MENU_ITEM_CLASS} text-fg`
          : iconOnly ? "btn-icon aria-expanded:bg-raised aria-expanded:text-fg"
          : inHeader ? `${selected && !updateNote && !saveError ? "btn-icon" : "btn-quiet"} simple-model aria-expanded:bg-raised aria-expanded:text-fg${none || updateNote || saveError ? " needs-you" : ""}`
          : `inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] hover:text-fg ${none ? "border-warn/40 text-warn" : "border-line text-muted hover:border-dim"}`}
      >
        {iconOnly ? <EffortDial level={effortLevel(efforts, dialEffort?.id)} /> : inMenu ? <>
          <EffortDial level={selected ? effortLevel(efforts, dialEffort?.id) : 0} />
          {emptyCatalog ? label : <>Model<span className="menu-value truncate">{label}</span></>}
          {none && <span className="menu-dot" aria-hidden />}
        </> : inHeader ? <>
          {selected ? (
            dialEffort ? <EffortDial level={effortLevel(efforts, dialEffort.id)} size={16} /> : <GaugeIcon size={16} />
          ) : <>
            <span className="truncate">{label}</span>
            <span className="menu-dot" role="img" aria-label={unavailableReason} />
          </>}
          {selected && (saveError || updateNote) && <span className="menu-dot" role="img" aria-label={saveError || updateNote} />}
        </> : <>
          {none && <span className="size-1.5 rounded-full bg-warn" aria-hidden />}
          <span className="truncate">{label}</span>
          {selected ? <EffortDial level={effortLevel(efforts, dialEffort?.id)} /> : <Icon name="down" size={11} />}
        </>}
      </button>
      {open && (
        <div
          ref={panel}
          role="dialog"
          aria-label="Model selector"
          data-shortcut-overlay
          tabIndex={-1}
          onKeyDown={event => {
            const target = event.target as HTMLElement;
            // Type any printable character while the selector is focused to jump straight into search.
            if (
              choices.length > 0 && !searchOpen && !gearOpen &&
              event.key.length === 1 && event.key !== " " &&
              !event.ctrlKey && !event.metaKey && !event.altKey &&
              target.tagName !== "INPUT" && target.tagName !== "TEXTAREA"
            ) {
              event.preventDefault();
              setSearchOpen(true);
              setSearch(event.key);
              return;
            }
            moveSelectorFocus(event, panel.current, searchField.current);
          }}
          className="fixed z-50 flex w-[22rem] !max-w-[calc(100vw-16px)] flex-col overflow-y-auto card shadow-2xl outline-none"
        >
          {!choices.length ? (
            <>
              <p className="px-3 py-3 text-[13px] text-muted">{unavailableReason}</p>
              <SignInRows agents={needsSignIn} />
              {updateRows}
              <div className="border-t border-line/60 px-3 py-1.5">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                  <ModelRefreshButton action={modelRefresh} />
                  {inProject ? <>
                    <button type="button" className="text-[12px] whitespace-nowrap text-muted hover:text-fg" onClick={() => { setOpen(false); setSetupOpen("models"); }}>Manage models…</button>
                    <button type="button" className="text-[12px] whitespace-nowrap text-dim hover:text-muted" onClick={() => { setOpen(false); setSetupOpen(true); }}>Manage sign-in…</button>
                  </> : <>
                    <Link to="/settings#models" className="text-[12px] whitespace-nowrap text-muted hover:text-fg" onClick={() => setOpen(false)}>Manage models…</Link>
                    <Link to="/settings#hosts" className="text-[12px] whitespace-nowrap text-dim hover:text-muted" onClick={() => setOpen(false)}>Manage sign-in…</Link>
                  </>}
                </div>
                <ModelRefreshFeedback action={modelRefresh} />
              </div>
            </>
          ) : (
            <>
              <div className="flex h-[39px] shrink-0 items-center gap-1 border-b border-line/60 px-2">
                {searchOpen ? (
                  <ModelSearch inputRef={searchField} value={search} onChange={setSearch}
                    onClose={() => { setSearch(""); setSearchOpen(false); panel.current?.focus(); }} />
                ) : (
                  <ModelScopeBar providers={providers} agents={agents} active={active}
                    onScope={(next) => { setScope(next); setGearOpen(false); }}
                    onSearch={() => { setGearOpen(false); setSearchOpen(true); }}>
                    <button
                      ref={gearButton}
                      type="button"
                      aria-label="Model settings"
                      aria-haspopup="menu"
                      aria-expanded={gearOpen}
                      title="Model settings"
                      onClick={() => setGearOpen((v) => !v)}
                      className={`flex size-[26px] items-center justify-center rounded-md transition-colors ${gearOpen ? "bg-raised text-fg" : "text-muted hover:bg-raised hover:text-fg"}`}
                    >
                      <Icon name="settings" size={13} />
                    </button>
                  </ModelScopeBar>
                )}
              </div>

              {gearOpen && (
                <div
                  ref={gearMenu}
                  role="menu"
                  aria-label="Model settings"
                  // The shared menu's surface and rows (Dropdown, MENU_ITEM_CLASS), as the header's ⋯ menu has.
                  className="absolute right-2 top-[38px] z-20 w-44 card shadow-2xl p-1"
                >
                  {projectId && effective && (
                    <button type="button" role="menuitem" className={`${MENU_ITEM_CLASS} text-fg`}
                      title="Use this model in every project without its own choice"
                      onClick={() => { setAppModel(effective); setGearOpen(false); gearButton.current?.focus(); }}>
                      Set as app default
                    </button>
                  )}
                  {inProject ? (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className={`${MENU_ITEM_CLASS} text-fg hover:bg-raised`}
                        onClick={() => { setGearOpen(false); setOpen(false); setSetupOpen("models"); }}
                      >
                        Manage models…
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className={`${MENU_ITEM_CLASS} text-fg hover:bg-raised`}
                        onClick={() => { setGearOpen(false); setOpen(false); setSetupOpen(true); }}
                      >
                        Manage sign-in…
                      </button>
                    </>
                  ) : (
                    <>
                      <Link
                        to="/settings#models"
                        role="menuitem"
                        className={`${MENU_ITEM_CLASS} text-fg hover:bg-raised`}
                        onClick={() => { setGearOpen(false); setOpen(false); }}
                      >
                        Manage models…
                      </Link>
                      <Link
                        to="/settings#hosts"
                        role="menuitem"
                        className={`${MENU_ITEM_CLASS} text-fg hover:bg-raised`}
                        onClick={() => { setGearOpen(false); setOpen(false); }}
                      >
                        Manage sign-in…
                      </Link>
                    </>
                  )}
                  <div className="my-1 border-t border-line" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    disabled={modelRefresh.busy}
                    className={`${MENU_ITEM_CLASS} text-fg`}
                    onClick={() => void modelRefresh.refresh()}
                  >
                    <span className={modelRefresh.busy ? "inline-flex animate-spin" : "inline-flex"}>
                      <Icon name="refresh" size={12} />
                    </span>
                    {modelRefresh.busy ? "Refreshing…" : "Refresh models"}
                  </button>
                </div>
              )}

              <div role="radiogroup" aria-label="Models" className="min-h-0 flex-1 max-h-[min(40vh,17rem)] overflow-y-auto p-1.5">
                {favRows.map(renderModelRow)}
                {favRows.length > 0 && otherRows.length > 0 && (
                  <div className="mx-2 my-1 border-t border-line/50" aria-hidden />
                )}
                {otherRows.map(renderModelRow)}
                {!scoped.length && (
                  <p className="px-2.5 py-3 text-[13px] text-muted">
                    {!query && active === "favorites" ? "Star a model to find it here." : "No matching models."}
                  </p>
                )}
              </div>

              {hasDock && (
                <div className="shrink-0 border-t border-line bg-bg/50">
                  {drawer !== "quota" && effective && hasOptions && !selectedInView && selected && (
                    <div className="flex items-center gap-1.5 px-3 pt-2 text-[11px] text-dim">
                      <ProviderIcon id={selected.agent} size={11} />
                      <span className="truncate">{selected.label}</span>
                    </div>
                  )}
                  {drawer === "none" ? (
                    <div className="flex items-center">
                      {effective && hasOptions ? (
                        TuneSummaryButton({
                          label: selected?.label,
                          efforts,
                          dialEffort,
                          effortSummary,
                          effortTitle,
                          speedOptions,
                          speedSummary,
                          onOpen: () => { setGearOpen(false); setDrawer("tune"); },
                        })
                      ) : (
                        <span className="flex-1" />
                      )}
                      {effective && hasOptions && quotaPillText && (
                        <span className="my-1.5 w-px self-stretch bg-line/70" aria-hidden="true" />
                      )}
                      {quotaPillText && (
                        <button
                          type="button"
                          aria-expanded={false}
                          aria-label="Subscription quota"
                          data-low={activeQuotaLow ? "true" : "false"}
                          title={activeQuotaTitle}
                          onClick={() => { setGearOpen(false); setDrawer("quota"); }}
                          className={`inline-flex shrink-0 items-center gap-1.5 px-2.5 py-2 text-[11.5px] font-medium tabular-nums transition-colors ${
                            activeQuotaLow
                              ? "bg-warn/10 text-warn hover:bg-warn/15"
                              : "text-muted hover:bg-raised/60 hover:text-fg"
                          }`}
                        >
                          <GaugeIcon size={12} />
                          <span>{quotaPillText}</span>
                          <Icon name="down" size={10} />
                        </button>
                      )}
                    </div>
                  ) : drawer === "tune" && effective && hasOptions ? (
                    // Called, not mounted: the drawer's <div> and its Done button must stay the same elements as the
                    // dock's <div> and Tune button, so React keeps the focused button and only flips aria-expanded.
                    TuneDrawer({
                      efforts,
                      dialEffort,
                      effortSummary,
                      effortValue: effective.effort,
                      speedOptions,
                      activeSpeedId,
                      onEffortChange: (effort) => choose({ effort }),
                      onSpeedChange: (v) => choose({ serviceTier: v || undefined }),
                      onDone: () => setDrawer("none"),
                    })
                  ) : quotaProviders.length > 0 ? (
                    QuotaDetails({
                      quotaProviders,
                      refreshingQuota,
                      onRefresh: () => void refreshQuota({ force: true }),
                      onDone: () => setDrawer("none"),
                    })
                  ) : null}
                </div>
              )}

              {(() => {
                const helperLine = helperModelsLine(effective, agents, helperSettings);
                return helperLine ? (
                  <Link
                    to="/settings#models"
                    data-model-helpers
                    title="Change Hearing and Vision models in Settings"
                    onClick={() => setOpen(false)}
                    className="flex items-center justify-between gap-2 border-t border-line/60 bg-bg/40 px-3 py-1.5 text-[11.5px] text-muted transition-colors hover:bg-raised/60 hover:text-fg"
                  >
                    <span className="truncate">{helperLine}</span>
                    <span className="shrink-0 opacity-70"><Icon name="chevron" size={11} /></span>
                  </Link>
                ) : null;
              })()}

              <SignInRows agents={needsSignIn} />
              {updateRows}

              {modelRefresh.result !== null && (
                <div className="border-t border-line/60 px-3 py-1.5">
                  <ModelRefreshFeedback action={modelRefresh} />
                </div>
              )}
            </>
          )}
          {projectId && (projectModel || effective) && (
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line/60 px-3 py-2 text-[12px]">
              <span className={missing ? "truncate text-warn" : "truncate text-muted"} role="status">
                {missing ? `${pick.model ?? AGENT_LABEL[pick.agent]} unavailable`
                  : projectModel ? "This project only" : "Using app default"}
              </span>
              <button type="button" className="shrink-0 font-medium text-muted hover:text-fg hover:underline"
                title={projectModel ? "Follow the app default for this project" : "Keep this model even if the app default changes"}
                onClick={() => {
                  saveProjectModel(projectModel ? null : effective);
                  if (projectModel) {
                    setScope("all");
                    setSearch("");
                    setSearchOpen(false);
                    setDrawer("none");
                  }
                }}>
                {projectModel ? "Use app default" : "Keep for this project"}
              </button>
            </div>
          )}
          {saveError && <p role="alert" className="border-t border-line/60 px-3 py-2 text-[12px] text-warn">{saveError}</p>}
        </div>
      )}
    </div>
  );
}
