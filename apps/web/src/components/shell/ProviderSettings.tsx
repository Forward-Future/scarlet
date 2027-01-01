import { trackSave } from "../../lib/pendingSaves";
import { useEffect, useState, type FormEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { AGENT_LABEL, PROVIDER_DEFAULT_URL, type AgentAvailability, type AgentId, type ExtraProvider } from "@scarlet/shared";
import { activeDevice, IS_MOCK } from "../../lib/client";
import { showsThisComputer } from "../../lib/computerApi";
import { desktop, isDesktop, type ProviderSettingsView } from "../../lib/desktop";
import { isComposing } from "../../lib/hotkeys";
import { refreshLinkedProviderUpdates } from "../../lib/otherComputersProviderUpdates";
import { refreshLinkedProjectCatalog } from "../../stores/computerScope";
import { isConfiguredAgent, onlineAgents, useHostsStore } from "../../stores/hosts";
import { hiddenModelChoices, modelChoices, useModelPreferences, visibleModelChoices } from "../../stores/modelPicker";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { ModelRefreshButton, ModelRefreshFeedback, useModelRefresh } from "../agent/ModelRefresh";
import { ProviderIcon } from "../agent/ModelProviders";
import { AgentSignIn, AgentUpdate, authLabel, canSignIn, SIGN_IN_ORDER, UpdateAllProviders, useLocalHost } from "./AgentSignIn";
import { ConfirmDialog, Icon, InlineError, Loading, Toggle } from "../ui/primitives";
import { LinkedModels, ModelsShownButton, ProviderModels } from "./ProviderModels";

const ROWS: ExtraProvider[] = ["ollama", "lmstudio", "openrouter", "custom"];

/** Whether two addresses are one server: a custom endpoint's saved key stays with the server it was given for. */
function sameServer(a: string, b: string | null | undefined): boolean {
  try {
    return new URL(a.trim()).origin === new URL(b ?? "").origin;
  } catch {
    return false;
  }
}

/** What a custom endpoint's row says: it lists whatever models its server does, so none are left out for tools. */
function customStatus(agent: AgentAvailability | undefined, view: ProviderSettingsView["custom"] | undefined): string {
  if (view?.problem) return view.problem;
  const url = view?.url;
  if (!agent?.installed) return url ? `Couldn’t reach ${url}.` : "Add the address of a server or proxy that speaks Anthropic’s API.";
  if (agent.loggedIn === false) return view?.hasKey ? "The server didn’t accept this key." : "The server needs a key.";
  const n = agent.models?.length ?? 0;
  if (!n) return "Reached, but it lists no models.";
  return `${n} ${n === 1 ? "model" : "models"} ready${url ? ` · ${url}` : ""}`;
}

/** Whether a provider is configured or active enough to show an on/off switch on its row. */
export function isProviderConfigured(
  id: ExtraProvider,
  agent: AgentAvailability | undefined,
  settings: ProviderSettingsView | null,
): boolean {
  if (id === "openrouter") return !!settings?.openrouter.hasKey;
  if (id === "custom") return !!settings?.custom.url;
  const local = settings?.[id];
  return !!agent?.installed || !!local?.url || !!local?.disabled;
}

/** The providers behind Add provider, as a sentence would list them. */
function nameList(ids: AgentId[]): string {
  const names = ids.map(id => id === "custom" ? "your own server" : AGENT_LABEL[id]);
  return names.length < 2 ? names[0]!.replace(/^y/, "Y") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

/** What one provider's row says about it, from what this computer's host found. */
export function providerStatus(id: ExtraProvider, agent: AgentAvailability | undefined, claude: AgentAvailability | undefined,
  settings: ProviderSettingsView | null): string {
  const view = settings?.[id];
  if (view?.disabled && isProviderConfigured(id, agent, settings)) return "Off";
  if (claude && !claude.installed) return "Needs Claude Code, which runs the edit. Install it above.";
  if (id === "custom") return customStatus(agent, settings?.custom);
  if (id === "openrouter" && settings && !settings.openrouter.hasKey) return "Add your OpenRouter key to use its models.";
  const customUrl = id !== "openrouter" ? settings?.[id].url : null;
  if (!agent?.installed) {
    if (id === "openrouter") return "Couldn’t reach OpenRouter.";
    if (customUrl) return `Couldn’t reach ${AGENT_LABEL[id]} at ${customUrl}.`;
    return `Not running. Start ${AGENT_LABEL[id]}${id === "lmstudio" ? "’s local server" : ""} on this computer.`;
  }
  if (agent.loggedIn === false) return "OpenRouter didn’t accept this key.";
  const n = agent.models?.length ?? 0;
  if (!n) return "Running, but none of its models can use tools, which editing needs.";
  const count = `${n} ${n === 1 ? "model" : "models"}`;
  return id === "openrouter" ? `${count}. Turn on the ones you want.` : `${count} ready${customUrl ? ` · ${customUrl}` : ""}`;
}

function openCodeStatus(agent: AgentAvailability) {
  if (!agent.installed) return "Install the OpenCode CLI, then refresh models.";
  if (agent.loggedIn === false) return "Run opencode auth login in a terminal, then refresh models.";
  const count = agent.models?.length ?? 0;
  if (!count) return "No models found. Check your OpenCode version and provider settings, then refresh models.";
  return `${count} ${count === 1 ? "model" : "models"} ready · Uses OpenCode directly`;
}

/**
 * Settings → Providers: each provider once, with who is signed in, the models the selector shows from it, and its setup.
 * The three plans come first. Ollama, LM Studio, OpenRouter, OpenCode and a custom endpoint join them once they are
 * found or set up, and wait behind Add provider until then. Claude Code runs the edit with all of those but OpenCode.
 */
export function ProviderSettings({ projectOpen = false, actions = null }: { projectOpen?: boolean; actions?: HTMLElement | null } = {}) {
  const liveHost = useLocalHost();
  const localRefresh = useModelRefresh();
  // The linked computer's list and provider update status are read alongside this computer's.
  const refresh = {
    ...localRefresh,
    refresh: async () => {
      await Promise.all([localRefresh.refresh(), refreshLinkedProjectCatalog()]);
      await refreshLinkedProviderUpdates(true);
    },
  };
  const [savedHost, setSavedHost] = useState<typeof liveHost>(null);
  const host = savedHost ?? liveHost;
  const [settings, setSettings] = useState<ProviderSettingsView | null>(null);
  const [editing, setEditing] = useState<ExtraProvider | null>(null);
  const [draft, setDraft] = useState("");
  /** A custom endpoint's key, typed beside its address. Empty keeps the saved one, as long as the server is the same. */
  const [keyDraft, setKeyDraft] = useState("");
  const [busy, setBusy] = useState(false);
  // While off, the host skips OpenCode discovery. Don't offer the installer until the new check finishes.
  const [checkingOpenCode, setCheckingOpenCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Remove key forgets the saved key, so it asks first.
  const [removingKey, setRemovingKey] = useState<"openrouter" | "custom" | null>(null);
  useEffect(() => setSavedHost(null), [liveHost]);
  useEffect(() => {
    if (!isDesktop()) return;
    desktop.providerSettings().then(setSettings, () => setSettings(null));
  }, []);
  const { hosts, customOpenaiModels, customClaudeModels, customGeminiModels, status, error: loadError } = useHostsStore();
  const prefs = useModelPreferences();
  const appModel = useUiStore(s => s.agent);
  const projectModel = useProjectStore(s => projectOpen ? s.current?.project.chatModel : undefined);
  const [adding, setAdding] = useState(false);
  // A project on a linked computer picks from that computer's models, which have a card of their own.
  const linked = projectOpen && showsThisComputer();
  const agents = onlineAgents(hosts, customOpenaiModels, customClaudeModels, customGeminiModels);
  const choices = modelChoices(agents);
  const hidden = hiddenModelChoices(prefs, choices);
  const shown = new Set(projectOpen && !linked
    ? visibleModelChoices(choices, projectModel ?? appModel, prefs) : choices.filter(m => !hidden.has(m)));
  // The list left open is open again on the next visit. With no model on show anywhere, the first one opens by itself.
  const { settingsProvider: opened, setSettingsProvider: setOpened } = prefs;
  const firstHidden = status !== "loading" && !shown.size ? choices[0]?.agent : undefined;
  useEffect(() => {
    if (firstHidden && !useModelPreferences.getState().settingsProvider) setOpened(firstHidden);
  }, [firstHidden, setOpened]);

  const agentOf = (id: string) => host?.agents.find(a => a.id === id);
  const save = async (change: Parameters<typeof desktop.saveProviderSettings>[0]) => {
    setBusy(true);
    setError(null);
    try {
      setSavedHost(await trackSave(desktop.saveProviderSettings(change)));
      setSettings(await desktop.providerSettings());
      setEditing(null);
      setDraft("");
      setKeyDraft("");
      void useHostsStore.getState().load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  /** A switch moves at once and stays usable, as do the others; the host is looked at again behind it. It moves back if the save fails. */
  const setUse = async (id: keyof ProviderSettingsView, on: boolean) => {
    if (id === "opencode") {
      refresh.clear();
      setCheckingOpenCode(on);
    }
    const mark = (disabled: boolean) => setSettings(s => s && ({ ...s, [id]: { ...s[id], disabled } }) as ProviderSettingsView);
    mark(!on);
    setError(null);
    if (!on && editing === id) setEditing(null);
    try {
      setSavedHost(await trackSave(desktop.saveProviderSettings({ provider: id, disabled: !on })));
      setSettings(await desktop.providerSettings());
      void useHostsStore.getState().load();
    } catch (err) {
      mark(on);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (id === "opencode" && on) setCheckingOpenCode(false);
    }
  };
  const open = (id: ExtraProvider) => {
    setEditing(editing === id ? null : id);
    setError(null);
    setDraft(id === "openrouter" ? "" : settings?.[id].url ?? "");
    setKeyDraft("");
  };
  const cancel = () => {
    setEditing(null);
    setError(null);
  };
  const onFormKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    // While an input method composes, Esc is its own.
    if (e.key !== "Escape" || isComposing(e)) return;
    e.preventDefault();
    e.stopPropagation();
    cancel();
  };
  const submit = (id: ExtraProvider) => (e: FormEvent) => {
    e.preventDefault();
    const value = draft.trim();
    const reenable = settings?.[id].disabled ? { disabled: false } : {};
    if (id === "custom") {
      // A new key always goes with the address the editor saw, even when the environment supplied it.
      const key = keyDraft.trim();
      const url = value || null;
      const fromEnv = !!settings?.custom.urlFromEnv && url === settings.custom.url;
      void save({ provider: id, ...(fromEnv && !key ? {} : { url }), ...(key ? { apiKey: key } : {}), ...reenable });
      return;
    }
    void save(id === "openrouter" ? { provider: id, apiKey: value || null, ...reenable } : { provider: id, url: value || null, ...reenable });
  };

  const remote = Boolean(activeDevice) && !showsThisComputer();
  const showSignIn = !IS_MOCK && !remote;
  const openCode = agentOf("opencode");
  const openCodeOff = settings?.opencode?.disabled;
  const signInAgents = showSignIn
    ? (host?.agents ?? []).filter((a): a is AgentAvailability & { id: (typeof SIGN_IN_ORDER)[number] } => canSignIn(a.id))
    : [];
  const listsModels = (id: AgentId) => choices.some(m => m.agent === id);
  const plans = SIGN_IN_ORDER.filter(id => signInAgents.some(a => a.id === id) || listsModels(id));
  const setUp = (id: AgentId) => listsModels(id)
    || (id === "opencode" ? !!openCode?.installed || !!openCodeOff || checkingOpenCode
      : ROWS.includes(id as ExtraProvider) && isProviderConfigured(id as ExtraProvider, agentOf(id), settings));
  const others: AgentId[] = [...(showSignIn && openCode ? ["opencode" as const] : []), ...(isDesktop() ? ROWS : [])];
  const extra = [...others, ...new Set(choices.map(m => m.agent).filter(id => !canSignIn(id) && !others.includes(id)))];
  const ready = extra.filter(setUp);
  const waiting = extra.filter(id => !setUp(id));

  const modelsButton = (id: AgentId) => listsModels(id) && (
    <ModelsShownButton id={`${id}-models`} catalog={choices.filter(m => m.agent === id)} shown={shown} open={opened === id}
      onToggle={() => setOpened(opened === id ? undefined : id)} />
  );
  const models = (id: AgentId) => opened === id && listsModels(id) && (
    <ProviderModels id={`${id}-models`} provider={id} catalog={choices.filter(m => m.agent === id)} shown={shown} />
  );

  const planRow = (id: (typeof SIGN_IN_ORDER)[number]) => {
    const a = signInAgents.find(agent => agent.id === id);
    const signedIn = !!a && isConfiguredAgent(a);
    const disconnected = !!a?.installed && !signedIn;
    return (
      <li key={id} className="py-2.5" data-provider={id}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <ProviderIcon id={id} size={16} />
          <div className="min-w-[100px] flex-1">
            <div className="flex items-center gap-2 text-[13px]">
              <span className="whitespace-nowrap">{AGENT_LABEL[id]}</span>
              {a && <span className={`size-1.5 rounded-full shrink-0 ${signedIn ? "bg-ok" : "bg-dim"}`} aria-hidden />}
            </div>
            {a && <div className={`text-[12px] ${signedIn || disconnected ? "text-muted" : "text-dim"}`}>
              {signedIn ? authLabel(a) : disconnected ? "Not signed in" : "Not installed on this computer"}
            </div>}
            {a && <AgentUpdate agent={a} />}
          </div>
          {!disconnected && modelsButton(id)}
          {a && <AgentSignIn agent={a} />}
        </div>
        {!disconnected && models(id)}
      </li>
    );
  };

  const openCodeRow = (agent: AgentAvailability) => (
    <li key="opencode" className="py-2.5" data-provider="opencode">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <ProviderIcon id="opencode" size={16} />
        <div className="min-w-[140px] flex-1">
          <div className="flex items-center gap-2 text-[13px]">OpenCode
            <span aria-hidden className={`size-1.5 rounded-full ${!openCodeOff && isConfiguredAgent(agent) ? "bg-ok" : "bg-dim"}`} />
          </div>
          <div className="text-[12px] text-muted">
            {openCodeOff ? "Off" : checkingOpenCode ? "Checking…" : openCodeStatus(agent)}
          </div>
        </div>
        {modelsButton("opencode")}
        {!openCodeOff && !checkingOpenCode && !agent.installed && <button type="button" className="btn-quiet" onClick={() => void desktop.openUrl("https://opencode.ai/docs/").catch(e => setError(String(e)))}>Get OpenCode</button>}
        <Toggle label="Use OpenCode" checked={!openCodeOff && (agent.installed || checkingOpenCode)}
          disabled={busy || !settings?.opencode || (!agent.installed && !openCodeOff && !checkingOpenCode)} onChange={v => void setUse("opencode", v)} />
      </div>
      {models("opencode")}
    </li>
  );

  const serverRow = (id: ExtraProvider) => {
    const agent = agentOf(id);
    const view = settings?.[id];
    const configured = isProviderConfigured(id, agent, settings);
    const checked = configured && !view?.disabled;
    const isKey = id === "openrouter";
    const isCustom = id === "custom";
    const keyView = isCustom ? settings?.custom : settings?.openrouter;
    const hasKey = !!keyView?.hasKey;
    const customUrl = !isKey && !isCustom ? settings?.[id].url : null;
    return (
      <li key={id} className="py-2.5" data-provider={id}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <ProviderIcon id={id} size={16} />
          <div className="min-w-[140px] flex-1">
            <div className="text-[13px]">{AGENT_LABEL[id]}</div>
            <div className="text-[12px] text-muted [overflow-wrap:anywhere]">{providerStatus(id, agent, agentOf("claude"), settings)}</div>
          </div>
          {modelsButton(id)}
          <button type="button" className="btn-quiet text-[12px]" aria-expanded={editing === id} onClick={() => open(id)}>
            Configure
          </button>
          <Toggle checked={checked} disabled={busy || !settings || !configured} label={`Use ${AGENT_LABEL[id]}`} onChange={v => void setUse(id, v)} />
        </div>
        {editing === id && (
          <form className="mt-2 flex flex-wrap items-center gap-2 pl-7" onSubmit={submit(id)} onKeyDown={onFormKeyDown}>
            <input className="field min-w-48 flex-1 text-[13px]" autoFocus value={draft} onChange={e => setDraft(e.target.value)}
              type={isKey ? "password" : "text"} inputMode={isKey ? undefined : "url"} autoComplete="off" spellCheck={false}
              aria-label={isKey ? "OpenRouter key" : `${AGENT_LABEL[id]} address`}
              placeholder={isKey ? "sk-or-…" : isCustom ? "http://127.0.0.1:4000" : PROVIDER_DEFAULT_URL[id]} />
            {isCustom && (
              <input className="field min-w-48 flex-1 text-[13px]" value={keyDraft} onChange={e => setKeyDraft(e.target.value)}
                type="password" autoComplete="off" spellCheck={false} aria-label="Custom endpoint key"
                placeholder={hasKey && sameServer(draft, settings?.custom.url) ? "Key saved · type to replace" : "Key (optional)"} />
            )}
            <button type="submit" className="btn-quiet text-[12px]" disabled={busy || (isKey && !draft.trim())}>{busy ? "Checking…" : "Save"}</button>
            {(isKey || isCustom) && hasKey && !keyView?.keyFromEnv && (
              <button type="button" className="btn-quiet text-[12px] text-muted" disabled={busy} onClick={() => setRemovingKey(isCustom ? "custom" : "openrouter")}>Remove key</button>
            )}
            {!isKey && customUrl && (
              <button type="button" className="btn-quiet text-[12px] text-muted" disabled={busy} onClick={() => void save({ provider: id, url: null })}>Use default</button>
            )}
            <button type="button" className="btn-quiet text-[12px] text-muted" disabled={busy} onClick={cancel}>Cancel</button>
            {isKey && settings?.openrouter.keyFromEnv && <p className="w-full text-[12px] text-dim">Using OPENROUTER_API_KEY from your environment until you save one here.</p>}
            {!isKey && !isCustom && <p className="w-full text-[12px] text-dim">Only needed if {AGENT_LABEL[id]} runs on another computer or custom port. Leave empty for {PROVIDER_DEFAULT_URL[id]}.</p>}
            {isCustom && settings?.custom.urlFromEnv && <p className="w-full text-[12px] text-dim">Using SCARLET_CUSTOM_URL from your environment until you save an address here.</p>}
            {isCustom && settings?.custom.keyFromEnv && <p className="w-full text-[12px] text-dim">Using SCARLET_CUSTOM_API_KEY from your environment until you save a key here.</p>}
            {isCustom && <p className="w-full text-[12px] text-dim">It needs Anthropic’s /v1/messages and a model list at /v1/models. For a key on another computer, use an https:// address. Leave the address empty to stop using it.</p>}
          </form>
        )}
        {models(id)}
      </li>
    );
  };

  const extraRow = (id: AgentId) => id === "opencode" && showSignIn && openCode ? openCodeRow(openCode)
    : isDesktop() && ROWS.includes(id as ExtraProvider) ? serverRow(id as ExtraProvider)
    : <li key={id} className="py-2.5" data-provider={id}>
      <div className="flex items-center gap-3">
        <ProviderIcon id={id} size={16} />
        <span className="min-w-0 flex-1 text-[13px]">{AGENT_LABEL[id]}</span>
        {modelsButton(id)}
      </div>
      {models(id)}
    </li>;

  const pageActions = <div className="flex items-center justify-end gap-1">
    <UpdateAllProviders agents={plans.flatMap(id => signInAgents.find(a => a.id === id) ?? [])} />
    <ModelRefreshButton action={refresh} />
  </div>;

  return (
    <>
    <section className="card p-5" id="hosts" aria-label="Providers">
      {actions ? createPortal(pageActions, actions) : pageActions}
      <ModelRefreshFeedback action={refresh} loadError={loadError} />
      {showSignIn && host?.error && <InlineError>{host.error}</InlineError>}
      {/* Every model a signed-in agent offers is listed, so none at all means its list couldn't be read. */}
      {!choices.length && agents.length > 0 && status !== "loading" && <p className="mb-2 text-[13px] text-muted">Couldn’t read the model list. Refresh models to try again, and update Claude Code, Codex or Gemini if it still fails.</p>}
      {showSignIn ? !host ? <div className="py-3"><Loading /></div>
        : !signInAgents.length && <div className="py-3 text-muted text-[12.5px]">Looking for Claude Code, Codex and Gemini on this computer…</div>
        : !plans.length && !ready.length && (status === "loading" ? <Loading label="Reading models…" />
          : !agents.length && <p className="text-[13px] text-muted">Models appear when Claude Code, Codex or Gemini is online.</p>)}
      <ul className="providers-list -my-2.5 divide-y divide-line/60" aria-label="Providers">
        {plans.map(planRow)}
        {ready.map(extraRow)}
        {waiting.length > 0 && (
          <li key="add" className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
            <div className="min-w-[140px] flex-1">
              <div className="text-[13px]">Other providers</div>
              <div className="text-[12px] text-muted">{nameList(waiting)}</div>
            </div>
            {!adding && <span className="flex items-center gap-2.5 opacity-60" aria-hidden>
              {waiting.map(id => <ProviderIcon key={id} id={id} size={14} />)}
            </span>}
            <button type="button" className="btn-ghost min-h-7 px-2.5 py-1 text-[12px]" aria-expanded={adding} onClick={() => setAdding(!adding)}>
              {adding ? "Done" : <><Icon name="plus" size={12} />Add provider</>}
            </button>
          </li>
        )}
        {adding && waiting.map(extraRow)}
      </ul>
      {error && <InlineError>{error}</InlineError>}
      <ConfirmDialog open={removingKey === "openrouter"} onClose={() => setRemovingKey(null)}
        onConfirm={() => save({ provider: "openrouter", apiKey: null, ...(settings?.openrouter.disabled ? { disabled: false } : {}) })}
        title="Remove your OpenRouter key?" confirmLabel="Remove key" danger
        body="Scarlet forgets the key saved on this computer, and OpenRouter’s models leave the model selector until you add one again." />
      <ConfirmDialog open={removingKey === "custom"} onClose={() => setRemovingKey(null)} onConfirm={() => save({ provider: "custom", apiKey: null })}
        title="Remove your custom endpoint’s key?" confirmLabel="Remove key" danger
        body="Scarlet forgets the key saved on this computer. A server that needs one stops offering its models until you add it again." />
    </section>
    {linked && <LinkedModels />}
    </>
  );
}
