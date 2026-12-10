/**
 * The pieces of the model selector that every place choosing a model shares: the bar of providers with search, the
 * search field, and a model's row with what it can see and hear. The workspace model button (`AgentChip`) and every
 * field-based model picker (`ModelSelectorPicker`) draw the same selector from them.
 */
import { useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import { chooseListener, chooseWatcher, inspectSelectedModels, modelAbilities, modelInputModalities, type AgentHost, type AgentId, type Listener, type MediaModelSetting, type ModelAbilities, type TaskModelType } from "@scarlet/shared";
import { useFloatingPosition } from "../../lib/uiHooks";
import { AGENT_LABEL, type OnlineAgent } from "../../stores/hosts";
import type { ModelChoice } from "../../stores/modelPicker";
import { Icon } from "../ui/primitives";
import { FavoriteButton } from "./FavoriteButton";
import { ProviderIcon, type ModelScope } from "./ModelProviders";
import { LOW_QUOTA_THRESHOLD, formatQuotaTooltip, isSubscriptionProvider, minRemainingPercent } from "./subscriptionQuota";

/** The rows a scope and a search show, favorites first. A search looks across every provider. */
export function scopeModels(choices: ModelChoice[], favorites: readonly string[], search: string, active: ModelScope) {
  const query = search.trim().toLowerCase();
  const matches = choices.filter((m) => `${AGENT_LABEL[m.agent]} ${m.label} ${m.model ?? ""}`.toLowerCase().includes(query));
  const scoped = query || active === "all" ? matches
    : active === "favorites" ? matches.filter((m) => favorites.includes(m.key))
    : matches.filter((m) => m.agent === active);
  return {
    query,
    scoped,
    favRows: scoped.filter((m) => favorites.includes(m.key)),
    otherRows: scoped.filter((m) => !favorites.includes(m.key)),
    multiProvider: Boolean(query) || active === "all" || active === "favorites",
  };
}

/** The selector's top bar: All, Favorites and a button for each provider, then search, then `children` (the chat's gear). */
export function ModelScopeBar({ providers, agents, active, onScope, onSearch, children }: {
  providers: AgentId[];
  agents: OnlineAgent[];
  active: ModelScope;
  onScope(scope: ModelScope): void;
  onSearch(): void;
  children?: React.ReactNode;
}) {
  return <>
    <div role="group" aria-label="Providers" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
      <button
        type="button"
        aria-pressed={active === "all"}
        onClick={() => onScope("all")}
        className={`flex h-[26px] shrink-0 items-center rounded-md px-2 text-[11.5px] font-medium transition-colors ${active === "all" ? "bg-raised text-fg" : "text-muted hover:bg-raised/60 hover:text-fg"}`}
      >
        All
      </button>
      <button
        type="button"
        aria-label="Favorites"
        title="Favorites"
        aria-pressed={active === "favorites"}
        onClick={() => onScope("favorites")}
        className={`flex size-[26px] shrink-0 items-center justify-center rounded-md transition-colors ${active === "favorites" ? "bg-raised text-fg" : "text-muted hover:bg-raised/60 hover:text-fg"}`}
      >
        <Icon name="star" size={12} />
      </button>
      {providers.map((id) => {
        const agentInfo = agents.find((a) => a.id === id);
        const quota = agentInfo && isSubscriptionProvider(agentInfo) ? agentInfo.quota : undefined;
        const minPct = minRemainingPercent(quota, { agentId: id });
        const isLow = minPct !== undefined && minPct < LOW_QUOTA_THRESHOLD;
        const pillTitle = formatQuotaTooltip(AGENT_LABEL[id], quota, { agentId: id });
        return (
          <button
            key={id}
            type="button"
            aria-label={AGENT_LABEL[id]}
            title={pillTitle}
            aria-pressed={active === id}
            onClick={() => onScope(id)}
            className={`relative flex size-[26px] shrink-0 items-center justify-center rounded-md transition-colors ${active === id ? "bg-raised text-fg" : "text-muted opacity-75 hover:bg-raised/60 hover:opacity-100"}`}
          >
            <ProviderIcon id={id} size={14} />
            {minPct !== undefined && (
              <span
                data-quota-bar={id}
                data-low={isLow ? "true" : "false"}
                className="pointer-events-none absolute bottom-[2px] left-[4px] right-[4px] h-[2px] overflow-hidden rounded-full bg-line/70"
                aria-hidden="true"
              >
                <span
                  className={`block h-full rounded-full ${isLow ? "bg-warn" : "bg-fg/55"}`}
                  style={{ width: `${Math.max(4, Math.min(100, minPct))}%` }}
                />
              </span>
            )}
          </button>
        );
      })}
    </div>
    <div className="flex shrink-0 items-center gap-0.5 pl-1">
      <button
        type="button"
        aria-label="Search models"
        title="Search models"
        onClick={onSearch}
        className="flex size-[26px] items-center justify-center rounded-md text-muted hover:bg-raised hover:text-fg"
      >
        <Icon name="search" size={13} />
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
      <Icon name="search" size={13} />
      <input
        type="search"
        ref={inputRef}
        aria-label="Search models"
        placeholder="Search models…"
        className="min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-dim"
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
  if (!visionIssue && !hearingIssue) return { text: baseText, warn: false };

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

  // Automatic mode where a capable provider (e.g. Gemini) is signed out.
  const provider = visionIssue?.agent ?? hearingIssue?.agent;
  const providerName = provider ? AGENT_LABEL[provider] : "Provider";
  const roles = visionIssue && hearingIssue ? "No vision or hearing" : visionIssue ? "No vision" : "No hearing";
  return {
    text: `${roles} · ${providerName} signed out${where}`,
    warn: true,
    title: [visionIssue?.message, hearingIssue?.message].filter(Boolean).join(" "),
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
  const [open, setOpen] = useState(false);
  useFloatingPosition(open, ref, note, { rightOffset: 6 });
  const shown = abilities.video ? ABILITIES[2] : abilities.audio ? ABILITIES[1] : undefined;
  if (!shown) return null;
  return <>
    <span ref={ref} data-model-abilities aria-hidden
      className="ml-auto flex shrink-0 items-center pl-2 text-dim transition-colors group-hover:text-muted"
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
        className={`flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 pl-2.5 pr-1 text-left text-[13px] focus-visible:-outline-offset-2 ${selected ? "font-medium text-fg" : "text-muted group-hover:text-fg"}`}
      >
        <span className="flex w-3 shrink-0 items-center justify-center">
          {selected && <Icon name="check" size={12} />}
        </span>
        {multiProvider && <span className="shrink-0 opacity-85"><ProviderIcon id={choice.agent} size={13} /></span>}
        <span className="truncate">{label ?? choice.label}</span>
        {abilities && <ModelAbilityIcons abilities={abilities} />}
      </button>
      {favorite && choice.key && <FavoriteButton choice={choice as ModelChoice} revealOnHover />}
    </div>
  );
}
