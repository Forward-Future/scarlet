import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePopupState } from "../../lib/pageVisibility";
import type { AgentEffort, AgentId, AgentOptionId } from "@scarlet/shared";
import { isComposing } from "../../lib/hotkeys";
import { AGENT_LABEL, useHostsStore, type OnlineAgent } from "../../stores/hosts";
import { modelChoices, resolvedModelMap, useModelPreferences, type ModelChoice } from "../../stores/modelPicker";
import { Icon } from "../ui/primitives";
import { BoltIcon, EffortDial, TuneDrawer, TuneSummaryButton } from "./ModelControls";
import { describeModelOptions, normalizeSpeedTier, optionLabel, supportedOptions } from "./modelOptions";
import { ProviderIcon } from "./ModelProviders";
import { ModelRow, ModelScopeBar, ModelSearch, scopeModels, type PickerScope } from "./ModelSelectorParts";
import { moveSelectorFocus, placeModelSelector } from "./modelSelectorLayout";
import { QuotaDetails, QuotaSummaryButton } from "./QuotaDetails";
import { isQuotaStale, summarizeQuota } from "./subscriptionQuota";

/** Settings can keep the scope of a change visible while the selector covers its card. */
export const ModelPickerFooter = createContext<React.ReactNode>(null);

export interface ModelPickerSpecialOption {
  /** Stored value, such as "same" or "off". */
  value: string;
  /** Primary label shown in the selector row and trigger. */
  label: string;
  /** Quiet right-side description shown in the selector row. */
  description?: string;
}

export interface ModelPickerMissing {
  agent?: AgentId;
  model?: string;
  name: string;
  /** Parenthetical suffix, such as "not signed in", "offline", or "hidden". */
  status?: string;
}

export interface ModelPickerSelection {
  model: string;
  effort?: AgentEffort;
  serviceTier?: AgentOptionId;
}

export interface ModelSelectorPickerProps {
  id: string;
  /** The field's name for screen readers, such as "Default model for new projects" or "Model for Motion graphics". */
  label: string;
  /** Current value: either a special option's value or a model key ("agent:model"). */
  value: string;
  /** Let the editor explicitly save the model currently shown as a default. */
  allowReselect?: boolean;
  /** Optional saved thinking effort for the chosen model. */
  effort?: AgentEffort;
  /** Optional saved speed tier for the chosen model. */
  serviceTier?: AgentOptionId;
  /** Available models shown in the selector. */
  choices: ModelChoice[];
  /** Online agents (for provider tabs and subscription quotas). */
  agents: OnlineAgent[];
  /** Saved model that isn't currently available (not signed in, offline, or hidden): stays chosen and says so. */
  missing?: ModelPickerMissing;
  /** Special options shown before the model list when not searching (e.g. "Main model", "Off"). */
  leadingOptions?: readonly ModelPickerSpecialOption[];
  /** Override trigger text (e.g. "None" when no model is available). */
  triggerLabel?: string;
  /** Override trigger provider icon (`null` hides the icon). */
  triggerAgent?: AgentId | null;
  /** Override trigger tooltip text. */
  triggerTitle?: string;
  /** Open from a plain action, such as “Retry with…”, instead of showing a field with a saved value. */
  actionClassName?: string;
  /** Use muted trigger text color. */
  muted?: boolean;
  /** Use warning trigger styling (defaults to `Boolean(missing)`). */
  warn?: boolean;
  /** Disable opening the selector (e.g. while saving). */
  disabled?: boolean;
  /** Message shown when there are no models and no special options to list. */
  emptyMessage?: string;
  /** One-shot actions wait for confirmation so choosing a model leaves room to tune it. */
  confirmLabel?: string;
  onConfirm?(selection: ModelPickerSelection): void;
  onChange(value: ModelPickerSelection): void;
}

/** A settings field or one-request action that opens the same panel as the workspace button. */
export function ModelSelectorPicker({
  id,
  label,
  value,
  allowReselect,
  effort,
  serviceTier,
  choices,
  agents,
  missing,
  leadingOptions = [],
  triggerLabel,
  triggerAgent,
  triggerTitle,
  actionClassName,
  muted,
  warn,
  disabled,
  emptyMessage,
  confirmLabel,
  onConfirm,
  onChange,
}: ModelSelectorPickerProps) {
  const footer = useContext(ModelPickerFooter);
  const [open, setOpen] = usePopupState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  const activeSpecial = leadingOptions.find((o) => o.value === value);
  const chosen = activeSpecial ? undefined : choices.find((m) => m.key === value);
  const rawTier = chosen ? normalizeSpeedTier(chosen.agent, chosen.profiles, serviceTier) : undefined;
  const resolved = chosen ? supportedOptions(chosen.profiles, effort, rawTier) : { effort: undefined, serviceTier: undefined };
  const options = describeModelOptions(chosen, resolved);
  const canTune = Boolean(chosen && options.hasOptions);

  const missingLabel = missing ? `${missing.name} (${missing.status ?? "not signed in"})` : undefined;
  // While models are still being read, a saved model has no name to show yet: "…" stands in, never its internal key.
  const shown = triggerLabel ?? (activeSpecial ? activeSpecial.label : chosen?.label ?? missingLabel ?? "…");
  const shownAgent = triggerAgent !== undefined
    ? (triggerAgent ?? undefined)
    : activeSpecial ? undefined : (chosen?.agent ?? missing?.agent);
  const tuningNote = canTune
    ? [
      options.efforts.length > 0 ? options.effortTitle : undefined,
      options.speed ? `speed: ${optionLabel(options.speed)}` : undefined,
    ].filter(Boolean).join(", ")
    : "";
  const computedTitle = triggerTitle ?? (shownAgent
    ? `${AGENT_LABEL[shownAgent] ?? shownAgent} · ${shown}${tuningNote ? `. ${tuningNote}` : ""}`
    : shown);
  const triggerAriaLabel = `${label}: ${shown}${tuningNote ? `. ${tuningNote}` : ""}`;
  const isMuted = muted ?? Boolean(activeSpecial && !shownAgent);
  const isWarn = warn ?? Boolean(missing);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  const pickSpecial = (nextValue: string) => {
    close();
    if (value !== nextValue || effort !== undefined || serviceTier !== undefined) {
      onChange({ model: nextValue });
    }
  };

  const renderSpecialRow = (option: ModelPickerSpecialOption) => {
    const selected = value === option.value;
    return (
      <div key={option.value} className="group flex items-center rounded-md pr-1 hover:bg-raised">
        <button
          type="button"
          role="radio"
          aria-checked={selected}
          onClick={() => pickSpecial(option.value)}
          className={`flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 pl-2.5 pr-1 text-left text-[13px] focus-visible:-outline-offset-2 ${selected ? "font-medium text-fg" : "text-muted group-hover:text-fg"}`}
        >
          <span className="flex w-3 shrink-0 items-center justify-center">{selected && <Icon name="check" size={12} />}</span>
          <span className="truncate">{option.label}</span>
          {option.description && <span className="ml-auto shrink-0 pr-1 text-detail text-dim">{option.description}</span>}
        </button>
      </div>
    );
  };

  const renderMissingRow = () => {
    if (!missing || !missingLabel) return null;
    if (missing.agent) {
      return (
        <ModelRow
          choice={{ agent: missing.agent, label: missing.name }}
          label={missingLabel}
          selected
          multiProvider
          favorite={false}
          onPick={close}
        />
      );
    }
    return (
      <div className="group flex items-center rounded-md pr-1 hover:bg-raised">
        <button
          type="button"
          role="radio"
          aria-checked={true}
          onClick={close}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 pl-2.5 pr-1 text-left text-[13px] font-medium text-fg focus-visible:-outline-offset-2"
        >
          <span className="flex w-3 shrink-0 items-center justify-center"><Icon name="check" size={12} /></span>
          <span className="truncate">{missingLabel}</span>
        </button>
      </div>
    );
  };

  return (
    <div className="relative min-w-0" data-log-private>
      <button
        id={id}
        type="button"
        ref={trigger}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={actionClassName ? label : triggerAriaLabel}
        title={computedTitle}
        onClick={() => setOpen(!open)}
        className={actionClassName ?? `task-model-trigger${isMuted ? " is-muted" : ""}${isWarn ? " is-warn" : ""}`}
      >
        {actionClassName ? shown : <span className="task-model-trigger-value">
          {shownAgent && <span className="task-model-trigger-icon"><ProviderIcon id={shownAgent} size={13} /></span>}
          <span className="min-w-0 flex-1 truncate text-left">{shown}</span>
        </span>}
        {!actionClassName && chosen && options.efforts.length > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted" data-task-model-effort>
            <EffortDial level={options.dialLevel} size={13} />
            <span>{options.effortSummary}</span>
            {options.isNonStandardSpeed && <BoltIcon />}
          </span>
        )}
        {!actionClassName && chosen && options.efforts.length === 0 && options.isNonStandardSpeed && (
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted" data-task-model-speed>
            <BoltIcon />
            <span>{options.speedSummary}</span>
          </span>
        )}
        {!actionClassName && <span className={`task-model-trigger-chevron ${open ? "-rotate-90" : "rotate-90"}`}><Icon name="chevron" size={12} /></span>}
      </button>
      {open && (
        <ModelSelectorPanel trigger={trigger} setOpen={setOpen}
          choices={choices} agents={agents} chosen={chosen} resolved={resolved} allowReselect={allowReselect}
          leading={leadingOptions.length || missing ? <>{leadingOptions.map(renderSpecialRow)}{renderMissingRow()}</> : null}
          emptyMessage={emptyMessage ?? "No models available."}
          onPick={choice => onChange({ model: choice.key })}
          onTune={tuning => onChange({ model: value, ...tuning })}>
          {footer && <div className="flex shrink-0 border-t border-line px-3.5 py-2">{footer}</div>}
          {onConfirm && (
            <div className="flex justify-end border-t border-line px-2 py-1.5">
              <button type="button" className="btn-primary" disabled={!chosen} onClick={() => {
                if (!chosen) return;
                close();
                onConfirm({ model: chosen.key, ...resolved });
              }}>{confirmLabel}</button>
            </div>
          )}
        </ModelSelectorPanel>
      )}
    </div>
  );
}

/** Mounted only while open. All entry points share navigation, selection, tuning and quota. */
export function ModelSelectorPanel({
  trigger, setOpen, direction = "down", besideMenu = false, choices, agents, chosen, resolved,
  header, toolbar, updates, leading, emptyMessage, allowReselect, onPick, onTune, children,
}: {
  trigger: React.RefObject<HTMLButtonElement | null>;
  setOpen(open: boolean): void;
  direction?: "up" | "down";
  besideMenu?: boolean;
  choices: ModelChoice[];
  agents: OnlineAgent[];
  chosen?: ModelChoice;
  resolved: Pick<ModelPickerSelection, "effort" | "serviceTier">;
  header?: React.ReactNode;
  toolbar?: React.ReactNode;
  updates?: { title: string; rows: React.ReactNode };
  leading?: React.ReactNode;
  emptyMessage?: string;
  allowReselect?: boolean;
  onPick(choice: ModelChoice): void;
  onTune(tuning: Pick<ModelPickerSelection, "effort" | "serviceTier">): void;
  children?: React.ReactNode;
}) {
  const favorites = useModelPreferences((s) => s.favorites);
  const refreshingQuota = useHostsStore((s) => s.refreshingQuota);
  const refreshQuota = useHostsStore((s) => s.refreshQuota);
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [drawer, setDrawer] = useState<"none" | "tune" | "quota" | "updates">("none");
  const [scope, setScope] = useState<PickerScope>(chosen?.agent ?? "all");
  const [openingKey] = useState(chosen?.key);
  const panel = useRef<HTMLDivElement>(null);
  const searchField = useRef<HTMLInputElement>(null);

  const options = describeModelOptions(chosen, resolved);
  const canTune = Boolean(chosen && options.hasOptions);

  // Keep the signed-in Claude tab even when visibility settings hide its last model.
  // Capability-specific pickers already restrict agents to eligible providers.
  const hiddenClaude = choices.some(m => m.agent === "claude")
    ? [] : modelChoices(agents.filter(a => a.id === "claude"));
  const providers = agents.filter(a => (a.id === "claude" && hiddenClaude.length > 0)
    || choices.some(m => m.agent === a.id)).map(a => a.id);
  const active: PickerScope = scope === "all"
    ? scope
    : providers.find((p) => p === scope) ?? providers[0] ?? "all";
  const { query, favRows, otherRows, scoped, multiProvider } = scopeModels(choices, favorites, search, active, openingKey);
  const selectedInView = Boolean(chosen && scoped.some((m) => m.key === chosen.key));

  const { subscriptionAgents, quotaProviders, activeQuotaLow, activeQuotaTitle, quotaPillText } = summarizeQuota(agents, chosen);
  const hasDock = Boolean(canTune || quotaPillText);
  const showingUpdates = Boolean(updates && drawer === "updates");

  useEffect(() => {
    const now = Date.now();
    if (subscriptionAgents.some(a => isQuotaStale(a.quota, now))) void refreshQuota({ force: false });
  }, []);

  useLayoutEffect(() => {
    if (!panel.current || !trigger.current) return;
    const menu = panel.current, anchor = trigger.current;
    const place = () => placeModelSelector(menu, anchor, direction, besideMenu);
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
  }, [trigger, direction, besideMenu]);

  useLayoutEffect(() => {
    if (!panel.current || !trigger.current) return;
    placeModelSelector(panel.current, trigger.current, direction, besideMenu);
  }, [trigger, direction, besideMenu, drawer]);

  useEffect(() => {
    if (drawer === "updates" && !updates) setDrawer("none");
  }, [drawer, updates]);

  useEffect(() => {
    if (searchOpen) searchField.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (!panel.current?.contains(e.target as Node) && !trigger.current?.contains(e.target as Node)) setOpen(false);
    };
    // Esc closes the search first, then the selector, and nothing behind it: Settings and modals stay open.
    const esc = (e: KeyboardEvent) => {
      // While an input method composes in the search, Esc is its own.
      if (e.key !== "Escape" || isComposing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (searchOpen) {
        setSearch("");
        setSearchOpen(false);
        panel.current?.focus();
      } else {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", esc, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", esc, true);
    };
  }, [searchOpen, trigger, setOpen]);

  const tune = (next: { effort?: string; serviceTier?: string }, preferSpeed = false) => {
    if (!chosen) return;
    const targetEffort = "effort" in next ? next.effort : resolved.effort;
    const targetTier = "serviceTier" in next ? next.serviceTier : resolved.serviceTier;
    const normalizedTier = normalizeSpeedTier(chosen.agent, chosen.profiles, targetTier);
    const nextResolved = supportedOptions(chosen.profiles, targetEffort, normalizedTier, preferSpeed);
    if (nextResolved.effort === resolved.effort && nextResolved.serviceTier === resolved.serviceTier) return;
    onTune({
      ...(nextResolved.effort && { effort: nextResolved.effort }),
      ...(nextResolved.serviceTier && { serviceTier: nextResolved.serviceTier }),
    });
  };

  const row = (m: ModelChoice) => (
    <ModelRow key={m.key} choice={m} selected={m.key === chosen?.key} multiProvider={multiProvider}
      onPick={() => { if (allowReselect || m.key !== chosen?.key) onPick(m); }} />
  );

  const hasLeading = !query && Boolean(leading);
  const offerClaude = !query && hiddenClaude.length > 0 && (active === "claude" || !choices.length);
  const emptyText = scoped.length || offerClaude ? undefined
    : query ? "No matching models."
    : !choices.length && !hasLeading ? emptyMessage : undefined;

  return (
    <div
      ref={panel}
      role="dialog"
      aria-label="Model selector"
      data-shortcut-overlay
      tabIndex={-1}
      onKeyDown={(event) => {
        const target = event.target as HTMLElement;
        // Type to search, as in the workspace model selector.
        if (
          choices.length > 0 && !searchOpen &&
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
      // Size for the selected model up front so opening the effort slider doesn't move the menu.
      style={{ width: Math.max(276, options.efforts.length * 46) }}
      className="fixed z-50 flex !max-w-[calc(100vw-16px)] flex-col overflow-y-auto card rounded-[10px] shadow-2xl outline-none"
    >
      {header}
      {providers.length > 0 && (
        <div className="flex h-[41px] shrink-0 items-center gap-1 border-b border-line/60 px-2">
          {searchOpen
            ? <ModelSearch inputRef={searchField} value={search} onChange={setSearch} onClose={() => { setSearch(""); setSearchOpen(false); panel.current?.focus(); }} />
            : <ModelScopeBar providers={providers} agents={agents} active={active} onScope={setScope} onSearch={() => setSearchOpen(true)}>
                {updates && (
                  <button type="button" aria-label="Provider updates" aria-expanded={showingUpdates} title={updates.title}
                    onClick={() => setDrawer(showingUpdates ? "none" : "updates")}
                    className="flex size-[26px] items-center justify-center rounded-md text-muted hover:bg-raised hover:text-fg aria-expanded:bg-raised aria-expanded:text-fg">
                    <Icon name="update" size={15} />
                  </button>
                )}
                {toolbar}
              </ModelScopeBar>}
        </div>
      )}
      {(choices.length > 0 || hasLeading || emptyText || offerClaude) && (
        <div role="radiogroup" aria-label="Models" className="min-h-0 flex-1 max-h-[min(40vh,17rem)] overflow-y-auto p-1.5">
          {hasLeading && <>
            {leading}
            {(scoped.length > 0 || offerClaude) && <div className="mx-2 my-1 border-t border-line/50" aria-hidden />}
          </>}
          {favRows.map(row)}
          {favRows.length > 0 && otherRows.length > 0 && <div className="mx-2 my-1 border-t border-line/50" aria-hidden />}
          {otherRows.map(row)}
          {offerClaude && (
            <div className="px-2.5 py-2 text-[13px] text-muted">
              <p>All Claude models are hidden.</p>
              <button type="button" className="mt-1 font-medium text-fg hover:underline"
                onClick={() => useModelPreferences.getState().setVisible(hiddenClaude.map(m => m.key), true, resolvedModelMap(hiddenClaude))}>
                Show all Claude models
              </button>
            </div>
          )}
          {emptyText && <p className="px-2.5 py-3 text-[13px] text-muted">{emptyText}</p>}
        </div>
      )}
      {updates && (showingUpdates || !choices.length) && (
        <div className="shrink-0 bg-bg/50">
          {choices.length > 0 && (
            <button type="button" onClick={() => setDrawer("none")} className="flex h-[38px] w-full items-center justify-between border-t border-line/60 px-3.5 text-[12px] hover:bg-raised/40">
              <span className="text-muted">Provider updates</span>
              <span className="inline-flex items-center gap-1.5">Done<span className="rotate-180"><Icon name="down" size={12} /></span></span>
            </button>
          )}
          {updates.rows}
        </div>
      )}
      {choices.length > 0 && hasDock && !showingUpdates && (
        <div className="shrink-0 border-t border-line/60 bg-bg/50">
          {drawer !== "quota" && !selectedInView && chosen && (
            <div className="flex items-center gap-2 px-3.5 pt-2 text-detail text-muted">
              <ProviderIcon id={chosen.agent} size={11} />
              <span className="truncate">{chosen.label}</span>
            </div>
          )}
          {drawer === "tune" && canTune ? (
            // Called, not mounted: keeps the toggle button mounted across expand/collapse so focus stays put.
            TuneDrawer({
              efforts: options.efforts,
              dialEffort: options.dialEffort,
              effortSummary: options.effortSummary,
              effortValue: resolved.effort,
              speedOptions: options.speedOptions,
              activeSpeedId: options.activeSpeedId,
              onEffortChange: (nextEffort) => tune({ effort: nextEffort }),
              onSpeedChange: (v) => tune({ serviceTier: v || undefined }, true),
              onDone: () => setDrawer("none"),
            })
          ) : drawer === "quota" && quotaProviders.length > 0 ? (
            QuotaDetails({
              quotaProviders,
              refreshingQuota,
              onRefresh: () => void refreshQuota({ force: true }),
              onDone: () => setDrawer("none"),
            })
          ) : (
            <div className="flex items-center">
              {canTune ? (
                TuneSummaryButton({
                  label: chosen!.label,
                  efforts: options.efforts,
                  dialEffort: options.dialEffort,
                  effortSummary: options.effortSummary,
                  effortTitle: options.effortTitle,
                  speedOptions: options.speedOptions,
                  speedSummary: options.speedSummary,
                  isNonStandardSpeed: options.isNonStandardSpeed,
                  onOpen: () => setDrawer("tune"),
                })
              ) : (
                <span className="flex-1" />
              )}
              {quotaPillText && (
                QuotaSummaryButton({
                  pillText: quotaPillText,
                  low: activeQuotaLow,
                  title: activeQuotaTitle,
                  onOpen: () => setDrawer("quota"),
                })
              )}
            </div>
          )}
        </div>
      )}
      {children}
    </div>
  );
}
