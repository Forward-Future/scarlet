/**
 * The pieces of the model selector that every place choosing a model shares: the bar of providers with search, the
 * search field, and a model's row with what it can see and hear. The workspace model button (`AgentChip`) and every
 * field-based model picker (`ModelSelectorPicker`) draw the same selector from them.
 */
import { useLayoutEffect, useRef, type Ref } from "react";
import { usePopupState } from "../../lib/pageVisibility";
import { createPortal } from "react-dom";
import { chooseListener, chooseWatcher, inspectSelectedModels, mediaModelKey, modelAbilities, modelInputModalities, type AgentHost, type AgentId, type Listener, type MediaModelSetting, type ModelAbilities, type TaskModelType } from "@scarlet/shared";
import { useFloatingPosition } from "../../lib/uiHooks";
import { AGENT_LABEL, type OnlineAgent } from "../../stores/hosts";
import { modelSearchText, type ModelChoice } from "../../stores/modelPicker";
import { Icon } from "../ui/primitives";
import { FavoriteButton } from "./FavoriteButton";
import { ProviderIcon } from "./ModelProviders";
import { formatQuotaTooltip, isSubscriptionProvider } from "./subscriptionQuota";

export type PickerScope = "all" | AgentId;

/** The rows a scope and a search show, favorites first. A search looks across every provider. */
export function scopeModels(choices: ModelChoice[], favorites: readonly string[], search: string, active: PickerScope, openingKey?: string, selectedKey = openingKey) {
  const query = modelSearchText(search);
  const matches = choices.filter(m => !query || modelSearchText(`${AGENT_LABEL[m.agent]} ${m.label} ${m.model ?? ""}`).includes(query));
  // Linked catalogs can name the same release by an alias and by its full ID. Keep the actual
  // selected key for tuning and checkmarks, then prefer a favorite over the first matching row.
  const rows = new Map<string, ModelChoice>();
  const rank = (m: ModelChoice) => m.key === selectedKey ? 2 : favorites.includes(m.key) ? 1 : 0;
  for (const m of matches) {
    if (!query && active !== "all" && m.agent !== active) continue;
    const key = m.custom ? m.key : JSON.stringify([m.agent, m.label.trim().toLowerCase()]);
    const prior = rows.get(key);
    if (!prior || rank(m) > rank(prior)) rows.set(key, m);
  }
  const scoped = [...rows.values()];
  // Keep the opening choice near the top without moving a row out from under a click.
  const first = scoped.findIndex(m => m.key === openingKey);
  if (first > 0) scoped.unshift(...scoped.splice(first, 1));
  return {
    query,
    scoped,
    favRows: scoped.filter((m) => favorites.includes(m.key)),
    otherRows: scoped.filter((m) => !favorites.includes(m.key)),
    multiProvider: Boolean(query) || active === "all",
  };
}

/** The selector's top bar: All, connected providers, search and optional settings. */
export function ModelScopeBar({ providers, agents, active, onScope, onSearch, children }: {
  providers: AgentId[];
  agents: OnlineAgent[];
  active: PickerScope;
  onScope(scope: PickerScope): void;
  onSearch(): void;
  children?: React.ReactNode;
}) {
  const rail = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // A narrow picker may start on a provider beyond the visible end of the strip.
    const strip = rail.current;
    const tab = strip?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (strip && tab) {
      const bounds = strip.getBoundingClientRect();
      const button = tab.getBoundingClientRect();
      if (button.right > bounds.right) strip.scrollLeft += button.right - bounds.right;
      if (button.left < bounds.left) strip.scrollLeft -= bounds.left - button.left;
    }
  }, [active, providers.length]);

  return <>
    <div ref={rail} role="group" aria-label="Providers" className="flex min-w-0 flex-1 items-center gap-2.5 overflow-x-auto">
      <button
        type="button"
        aria-pressed={active === "all"}
        onClick={() => onScope("all")}
        className={`flex h-[26px] shrink-0 items-center rounded-md px-2.5 text-[12.5px] font-medium transition-colors ${active === "all" ? "bg-raised text-fg" : "text-muted hover:bg-raised/60 hover:text-fg"}`}
      >
        All
      </button>
      {providers.map((id) => {
        const agentInfo = agents.find((a) => a.id === id);
        const quota = agentInfo && isSubscriptionProvider(agentInfo) ? agentInfo.quota : undefined;
        const pillTitle = formatQuotaTooltip(AGENT_LABEL[id], quota, { agentId: id });
        return (
          <button
            key={id}
            type="button"
            aria-label={AGENT_LABEL[id]}
            title={pillTitle}
            aria-pressed={active === id}
            onClick={() => onScope(id)}
            className={`flex size-[26px] shrink-0 items-center justify-center rounded-md transition-colors ${active === id ? "bg-raised text-fg" : "text-muted hover:bg-raised/60"}`}
          >
            <ProviderIcon id={id} size={15} />
          </button>
        );
      })}
    </div>
    <div className="flex shrink-0 items-center gap-1.5 pl-1">
      <button
        type="button"
        aria-label="Search models"
        title="Search models"
        onClick={onSearch}
        className="flex size-[26px] items-center justify-center rounded-md text-muted hover:bg-raised hover:text-fg"
      >
        <Icon name="search" size={15} />
      </button>
      {children}
    </div>
  </>;
}

/** The search that takes the bar's place while it's open. */
export function ModelSearch({ inputRef, value, onChange, onClose }: {
  inputRef: Ref<HTMLInputElement>;
  value: string;
  onChange(value: string): void;
  onClose(): void;
}) {
  return (
    <label className="flex min-w-0 flex-1 items-center gap-2 pl-1 text-muted">
      <Icon name="search" size={15} />
      <input
        type="search"
        ref={inputRef}
        aria-label="Search models"
        placeholder="Search models…"
        className="min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-dim [&::-webkit-search-cancel-button]:hidden"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <button
        type="button"
        aria-label="Close search"
        title="Close search"
        onClick={onClose}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted hover:bg-raised hover:text-fg"
      >
        <Icon name="x" size={12} />
      </button>
    </label>
  );
}

/** What a model takes in of the footage, as the selector marks it: an icon each, in this order. */
const ABILITIES = [
  { key: "images", icon: "image", can: "sees pictures", cannot: "see pictures" },
  { key: "audio", icon: "audio", can: "hears sound", cannot: "hear sound" },
  { key: "video", icon: "film", can: "watches video", cannot: "watch video" },
] as const;

const listed = (words: readonly string[], last: "and" | "or") =>
  words.length > 1 ? `${words.slice(0, -1).join(", ")} ${last} ${words.at(-1)}` : words[0] ?? "";
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** One plain sentence on what a model takes in of the footage: "Sees pictures and hears sound. Can't watch video." */
export function abilitiesSentence(abilities: ModelAbilities): string {
  if (abilities.sampledVision) return "Sees pictures and hears sound. Reviews video using timestamped frames.";
  const can = ABILITIES.filter(a => abilities[a.key]).map(a => a.can);
  const cannot = ABILITIES.filter(a => !abilities[a.key]).map(a => a.cannot);
  if (!can.length) return `Reads text only: can’t ${listed(cannot, "or")}.`;
  return `${capital(listed(can, "and"))}.${cannot.length ? ` Can’t ${listed(cannot, "or")}.` : ""}`;
}

/**
 * One quiet line for the bottom of the chat's model selector, saying which helper models cover what the selected
 * main editor model can't do on its own (Hearing and/or Vision). Nothing when the selected model already does both.
 */
export function helperModelsLine(
  selected: { agent: string; model?: string } | null | undefined,
  agents: readonly Pick<OnlineAgent, "id" | "models" | "defaultModel" | "modelLabels">[],
  settings: { listening?: MediaModelSetting; watching?: MediaModelSetting } = {},
  hosts?: readonly AgentHost[],
): string | undefined {
  if (!selected) return undefined;
  const signedIn = hosts?.length ? hosts.filter(h => h.online).flatMap(h => h.agents)
    : agents.map(a => ({ id: a.id, installed: true, loggedIn: true, model: a.defaultModel, models: a.models }));
  const own = modelAbilities(selected.agent, selected.model, modelInputModalities(signedIn, selected.agent, selected.model));
  const needsHearing = !own.audio;
  const needsVision = !own.video;
  if (!needsHearing && !needsVision) return undefined;
  const listening = settings.listening ?? "auto";
  const watching = settings.watching ?? "auto";
  const nameOf = (l: Listener) => l.agent === "gemini" && !l.model ? "Gemini"
    : agents.find(a => a.id === l.agent)?.modelLabels?.[l.model ?? ""]?.name ?? l.model ?? AGENT_LABEL[l.agent as AgentId] ?? l.agent;
  const hearer = needsHearing ? chooseListener(signedIn, listening) : undefined;
  const watcher = needsVision ? chooseWatcher(signedIn, watching) : undefined;
  const hearerName = hearer && nameOf(hearer);
  const watcherName = watcher && nameOf(watcher);
  if (needsHearing && needsVision) {
    if (hearerName && watcherName) {
      return hearerName === watcherName
        ? `Hearing & vision · ${hearerName}`
        : `Hearing · ${hearerName} · Vision · ${watcherName}`;
    }
    if (hearerName) return `Hearing · ${hearerName} · ${watching === "off" ? "Vision off" : "No vision model"}`;
    if (watcherName) return `${listening === "off" ? "Hearing off" : "No hearing model"} · Vision · ${watcherName}`;
    return listening === "off" && watching === "off" ? "Hearing & vision off" : "No hearing or vision model";
  }
  if (needsVision) return watcherName ? `Vision · ${watcherName}` : watching === "off" ? "Vision off" : "No vision model";
  return hearerName ? `Hearing · ${hearerName}` : listening === "off" ? "Hearing off" : "No hearing model";
}

export interface HelperModelsNotice {
  text: string;
  warn: boolean;
  /** Quiet nudge shown when optional Vision or Hearing is left unset with no capable model signed in. */
  optional?: boolean;
  title?: string;
}

/**
 * Richer version of `helperModelsLine` that names explicitly selected unavailable models and
 * signed-out providers (including which computer they're signed out on) so Vision/Hearing gaps
 * never hide behind muted generic text.
 */
export function compactReasonLabel(reason: string): string {
  switch (reason) {
    case "signed_out": return "signed out";
    case "invalid_key": return "invalid key";
    case "not_installed": return "not installed";
    case "host_offline": return "offline";
    default: return "unavailable";
  }
}

export function describeHelperModels(
  selected: { agent: AgentId; model?: string } | null | undefined,
  agents: readonly Pick<OnlineAgent, "id" | "models" | "defaultModel" | "modelLabels">[],
  settings: { listening?: MediaModelSetting; watching?: MediaModelSetting; taskModels?: readonly TaskModelType[] } = {},
  opts: { hosts?: readonly AgentHost[]; computerName?: string; omitLocationInText?: boolean } = {},
): HelperModelsNotice | undefined {
  if (!selected) return undefined;
  const baseText = helperModelsLine(selected, agents, settings, opts.hosts);
  if (!baseText) return undefined;
  if (!opts.hosts?.length) return { text: baseText, warn: false };

  const report = inspectSelectedModels({
    hosts: opts.hosts,
    main: selected,
    settings,
    computerName: opts.computerName,
  });
  if (!report.hasScannedOnlineHost) return { text: baseText, warn: false };

  const visionIssue = report.activeHelperIssues.find((i) => i.role === "vision");
  const hearingIssue = report.activeHelperIssues.find((i) => i.role === "hearing");

  const where = opts.computerName && !opts.omitLocationInText ? ` on ${opts.computerName}` : "";
  const lowerFirst = (s: string) => s ? s[0]!.toLowerCase() + s.slice(1) : s;
  const statusOf = (i: NonNullable<typeof visionIssue>) =>
    opts.omitLocationInText ? compactReasonLabel(i.reason) : lowerFirst(i.shortStatus);
  const explicitIssues = [visionIssue, hearingIssue].filter((i): i is NonNullable<typeof i> => Boolean(i?.explicit));
  if (explicitIssues.length === 2 && visionIssue!.modelLabel === hearingIssue!.modelLabel && visionIssue!.reason === hearingIssue!.reason) {
    return {
      text: `Hearing & vision · ${visionIssue!.modelLabel} (${statusOf(visionIssue!)})`,
      warn: true,
      title: `${visionIssue!.message} ${hearingIssue!.message}`,
    };
  }
  if (explicitIssues.length > 0) {
    const parts = explicitIssues.map((i) => `${i.roleLabel} · ${i.modelLabel} (${statusOf(i)})`);
    return {
      text: parts.join(" · "),
      warn: true,
      title: explicitIssues.map((i) => i.message).join(" "),
    };
  }

  // Vision and Hearing are optional when left automatic, so invite enabling them quietly rather than warning.
  const signedIn = opts.hosts.filter((h) => h.online).flatMap((h) => h.agents);
  const own = modelAbilities(selected.agent, selected.model, modelInputModalities(signedIn, selected.agent, selected.model));
  const listening = settings.listening ?? "auto";
  const watching = settings.watching ?? "auto";
  const wantsVision = Boolean(visionIssue) || (!own.video && mediaModelKey(watching) !== "off" && !chooseWatcher(signedIn, watching));
  const wantsHearing = Boolean(hearingIssue) || (!own.audio && mediaModelKey(listening) !== "off" && !chooseListener(signedIn, listening));
  if (!wantsVision && !wantsHearing) return { text: baseText, warn: false };

  const roles = wantsVision && wantsHearing ? "Vision & hearing" : wantsVision ? "Vision" : "Hearing";
  const ability = wantsVision && wantsHearing ? "watch video and hear audio" : wantsVision ? "watch video" : "hear audio";
  const issue = visionIssue ?? hearingIssue;
  const providerName = issue?.agent ? AGENT_LABEL[issue.agent] : undefined;
  const hint = providerName
    ? (issue?.reason === "invalid_key"
      ? `Update your ${providerName} API key${where} so Scarlet can also ${ability}.`
      : `Sign in to ${providerName}${where} so Scarlet can also ${ability}.`)
    : `Connect a model that can ${ability} so Scarlet can review your edit directly.`;
  return {
    text: `Optional · Add ${roles}`,
    warn: false,
    optional: true,
    title: hint,
  };
}

/**
 * A model's abilities at the end of its row, kept to one quiet icon for what sets it apart: a film strip for a model
 * that watches video (it sees and hears too), else a waveform for one that hears. Nearly every model sees pictures, so
 * that alone has no icon. The sentence saying all of it shows the moment the pointer rests on the icon, as an icon
 * button's name shows.
 */
function ModelAbilityIcons({ abilities }: { abilities: ModelAbilities }) {
  const ref = useRef<HTMLSpanElement>(null);
  const note = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = usePopupState(false);
  useFloatingPosition(open, ref, note, { rightOffset: 6 });
  const shown = abilities.video ? ABILITIES[2] : abilities.audio ? ABILITIES[1] : undefined;
  if (!shown) return null;
  return <>
    <span ref={ref} data-model-abilities aria-hidden
      className="ml-auto flex shrink-0 items-center text-muted opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
      onPointerEnter={e => { if (e.pointerType !== "touch") setOpen(true); }} onPointerLeave={() => setOpen(false)}>
      <Icon name={shown.icon} size={12} />
    </span>
    {/* Over the selector, inside any open modal dialog's top layer, and wide enough for the sentence. */}
    {open && createPortal(<span ref={note} className="button-tip" style={{ zIndex: 60, maxWidth: "min(340px, calc(100vw - 16px))" }} aria-hidden>
      {abilitiesSentence(abilities)}
    </span>, ref.current?.closest("dialog") ?? document.body)}
  </>;
}

/**
 * One model in the selector: a check when it's the one chosen, its provider's mark across providers, what it can see
 * and hear of the footage, and its star.
 */
export function ModelRow({ choice, selected, multiProvider, onPick, label, favorite = true }: {
  choice: Pick<ModelChoice, "agent" | "label"> & Partial<ModelChoice>;
  selected: boolean;
  multiProvider: boolean;
  onPick(): void;
  /** What the row says, when it isn't the model's own name. */
  label?: string;
  /** Whether the row has its star. A model that isn't signed in has none. */
  favorite?: boolean;
}) {
  // A model that isn't signed in has no key, and isn't marked: what it could do there isn't known.
  const inputs = choice.profiles?.find(p => p.inputModalities?.length)?.inputModalities;
  const abilities = choice.key && !choice.imageGenerator ? modelAbilities(choice.agent, choice.model, inputs) : undefined;
  return (
    <div className="group flex items-center rounded-md pr-1 hover:bg-raised">
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        aria-label={`${AGENT_LABEL[choice.agent]} · ${label ?? choice.label}`}
        aria-description={abilities && abilitiesSentence(abilities)}
        onClick={onPick}
        className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-md py-1.5 pl-2 pr-1 text-left text-[13.5px] leading-5 focus-visible:-outline-offset-2 ${selected ? "font-medium text-fg" : "text-muted group-hover:text-fg group-focus-within:text-fg"}`}
      >
        <span className="flex w-3 shrink-0 items-center justify-center">
          {selected && <Icon name="check" size={12} />}
        </span>
        {multiProvider && <span className="shrink-0 opacity-85"><ProviderIcon id={choice.agent} size={14} /></span>}
        <span className="truncate">{label ?? choice.label}</span>
        {abilities && <ModelAbilityIcons abilities={abilities} />}
      </button>
      {favorite && choice.key && <FavoriteButton choice={choice as ModelChoice} revealOnHover />}
    </div>
  );
}
