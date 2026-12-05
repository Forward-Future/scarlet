import { useEffect, useState, type FormEvent, type KeyboardEvent } from "react";
import { AGENT_LABEL, PROVIDER_DEFAULT_URL, type AgentAvailability, type ExtraProvider } from "@scarlet/shared";
import { desktop, isDesktop, type ProviderSettingsView } from "../../lib/desktop";
import { isComposing } from "../../lib/hotkeys";
import { useHostsStore } from "../../stores/hosts";
import { ProviderIcon } from "../agent/ModelProviders";
import { useLocalHost } from "./AgentSignIn";
import { ConfirmDialog, InlineError, SectionTitle, Toggle } from "../ui/primitives";

const ROWS: ExtraProvider[] = ["ollama", "lmstudio", "openrouter", "deepseek", "minimax", "custom"];

/** The providers that take an API key rather than an address, and the environment variable each also reads. */
const KEY_ENV: Partial<Record<ExtraProvider, string>> = {
  openrouter: "OPENROUTER_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  minimax: "MINIMAX_API_KEY",
};

function isKeyProvider(id: ExtraProvider): id is "openrouter" | "deepseek" | "minimax" {
  return id === "openrouter" || id === "deepseek" || id === "minimax";
}

/** Whether two addresses are one server: a custom endpoint's saved key stays with the server it was given for. */
function sameServer(a: string, b: string | null | undefined): boolean {
  try {
    return new URL(a.trim()).origin === new URL(b ?? "").origin;
  } catch {
    return false;
  }
}

/** A key provider's saved key and switch, however the view is typed. */
function keyViewOf(id: ExtraProvider, settings: ProviderSettingsView | null) {
  if (!settings) return undefined;
  if (id === "openrouter") return settings.openrouter;
  if (id === "deepseek") return settings.deepseek;
  if (id === "minimax") return settings.minimax;
  return undefined;
}

/** What a custom endpoint's row says: it lists whatever models its server does, so none are left out for tools. */
function customStatus(agent: AgentAvailability | undefined, view: ProviderSettingsView["custom"] | undefined): string {
  const url = view?.url;
  if (!agent?.installed) return url ? `Couldn’t reach ${url}.` : "Add the address of a server or proxy that speaks Anthropic’s API.";
  if (agent.loggedIn === false) return view?.hasKey ? "The server didn’t accept this key." : "The server needs a key.";
  const n = agent.models?.length ?? 0;
  if (!n) return "Reached, but it lists no models.";
  return `${n} ${n === 1 ? "model" : "models"} ready${url ? ` · ${url}` : ""}`;
}

/** What one provider's row says about it, from what this computer's host found. */
export function providerStatus(id: ExtraProvider, agent: AgentAvailability | undefined, claude: AgentAvailability | undefined,
  settings: ProviderSettingsView | null): string {
  const view = settings?.[id];
  if (view?.disabled) return "Off";
  if (claude && !claude.installed) return "Needs Claude Code, which runs the edit. Install it under General.";
  if (id === "custom") return customStatus(agent, settings?.custom);
  if (isKeyProvider(id)) {
    const keyView = keyViewOf(id, settings);
    if (settings && !keyView?.hasKey) return `Add your ${AGENT_LABEL[id]} key to use its models.`;
    if (!agent?.installed) return `Couldn’t reach ${AGENT_LABEL[id]}.`;
    if (agent.loggedIn === false) return `${AGENT_LABEL[id]} didn’t accept this key.`;
    const n = agent.models?.length ?? 0;
    if (!n) return "Running, but none of its models can use tools, which editing needs.";
    const count = `${n} ${n === 1 ? "model" : "models"}`;
    return id === "openrouter" ? `${count}. Turn on the ones you want in Model selector above.` : `${count} ready`;
  }
  const customUrl = (settings?.[id as "ollama" | "lmstudio"])?.url;
  if (!agent?.installed) {
    if (customUrl) return `Couldn’t reach ${AGENT_LABEL[id]} at ${customUrl}.`;
    return `Not running. Start ${AGENT_LABEL[id]}${id === "lmstudio" ? "’s local server" : ""} on this computer.`;
  }
  const n = agent.models?.length ?? 0;
  if (!n) return "Running, but none of its models can use tools, which editing needs.";
  const count = `${n} ${n === 1 ? "model" : "models"}`;
  return `${count} ready${customUrl ? ` · ${customUrl}` : ""}`;
}

/**
 * Ollama, LM Studio, OpenRouter, DeepSeek, MiniMax and a custom endpoint: models beside the three plans, set up here
 * and nowhere else in the interface. Each shows up in the model selector only once it has models ready, and Claude
 * Code runs the edit with them. One row each: what it found, a switch to leave it out, and its address or key behind a
 * button.
 */
export function ProviderSettings() {
  const liveHost = useLocalHost();
  const [savedHost, setSavedHost] = useState<typeof liveHost>(null);
  const host = savedHost ?? liveHost;
  const [settings, setSettings] = useState<ProviderSettingsView | null>(null);
  const [editing, setEditing] = useState<ExtraProvider | null>(null);
  const [draft, setDraft] = useState("");
  /** A custom endpoint's key, typed beside its address. Empty keeps the saved one, as long as the server is the same. */
  const [keyDraft, setKeyDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Remove key forgets the saved key, so it asks first.
  const [removingKey, setRemovingKey] = useState<ExtraProvider | null>(null);
  useEffect(() => setSavedHost(null), [liveHost]);
  useEffect(() => {
    if (!isDesktop()) return;
    desktop.providerSettings().then(setSettings, () => setSettings(null));
  }, []);
  if (!isDesktop()) return null;

  const agentOf = (id: string) => host?.agents.find(a => a.id === id);
  const save = async (change: Parameters<typeof desktop.saveProviderSettings>[0]) => {
    setBusy(true);
    setError(null);
    try {
      setSavedHost(await desktop.saveProviderSettings(change));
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
  const setUse = async (id: ExtraProvider, on: boolean) => {
    const mark = (disabled: boolean) => setSettings(s => s && ({ ...s, [id]: { ...s[id], disabled } }) as ProviderSettingsView);
    mark(!on);
    setError(null);
    if (!on && editing === id) setEditing(null);
    try {
      setSavedHost(await desktop.saveProviderSettings({ provider: id, disabled: !on }));
      setSettings(await desktop.providerSettings());
      void useHostsStore.getState().load();
    } catch (err) {
      mark(on);
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const open = (id: ExtraProvider) => {
    setEditing(editing === id ? null : id);
    setError(null);
    setDraft(isKeyProvider(id) ? "" : id === "custom" ? settings?.custom.url ?? "" : settings?.[id as "ollama" | "lmstudio"]?.url ?? "");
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
    if (id === "custom") {
      // The address as typed, unless it is the environment's left as it was; the key only when one was typed, so the
      // saved one stays with its server.
      const key = keyDraft.trim();
      const url = value || null;
      const fromEnv = !!settings?.custom.urlFromEnv && url === settings.custom.url;
      void save({ provider: id, ...(fromEnv ? {} : { url }), ...(key ? { apiKey: key } : {}) });
      return;
    }
    void save(isKeyProvider(id) ? { provider: id, apiKey: value || null } : { provider: id, url: value || null });
  };

  return (
    <section className="card p-5" aria-labelledby="providers-heading">
      <SectionTitle><span id="providers-heading">Other providers</span></SectionTitle>
      <p className="text-[13px] text-muted mb-3">Models on this computer through Ollama or LM Studio, hosted ones through OpenRouter, DeepSeek or MiniMax, or any server or proxy that speaks Anthropic’s API. Each appears in the model selector once it’s ready.</p>
      <ul className="divide-y divide-line/60">
        {ROWS.map(id => {
          const view = settings?.[id];
          const on = !view?.disabled;
          const isKey = isKeyProvider(id);
          const isCustom = id === "custom";
          const keyView = isCustom ? settings?.custom : keyViewOf(id, settings);
          const hasKey = !!keyView?.hasKey;
          const customUrl = !isKey && !isCustom ? (settings?.[id as "ollama" | "lmstudio"])?.url : null;
          const opener = isCustom ? (settings?.custom.url ? "Change" : "Set up") : isKey ? (hasKey ? "Change key" : "Add key") : "Address";
          return (
            <li key={id} className="py-2.5" data-provider={id}>
              <div className="flex items-center gap-3">
                <ProviderIcon id={id} size={16} />
                <div className="min-w-0 flex-1">
                  <div className="text-[13px]">{AGENT_LABEL[id]}</div>
                  <div className="text-[12px] text-muted">{providerStatus(id, agentOf(id), agentOf("claude"), settings)}</div>
                </div>
                {on && <button type="button" className="btn-quiet text-[12px]" aria-expanded={editing === id} onClick={() => open(id)}>
                  {opener}
                </button>}
                <Toggle checked={on} disabled={busy || !settings} label={`Use ${AGENT_LABEL[id]}`} onChange={v => void setUse(id, v)} />
              </div>
              {editing === id && (
                <form className="mt-2 flex flex-wrap items-center gap-2 pl-7" onSubmit={submit(id)} onKeyDown={onFormKeyDown}>
                  <input className="field min-w-48 flex-1 text-[13px]" autoFocus value={draft} onChange={e => setDraft(e.target.value)}
                    type={isKey ? "password" : "text"} inputMode={isKey ? undefined : "url"} autoComplete="off" spellCheck={false}
                    aria-label={isKey ? `${AGENT_LABEL[id]} key` : `${AGENT_LABEL[id]} address`}
                    placeholder={isKey ? "API key" : isCustom ? "http://127.0.0.1:4000" : PROVIDER_DEFAULT_URL[id]} />
                  {isCustom && (
                    <input className="field min-w-48 flex-1 text-[13px]" value={keyDraft} onChange={e => setKeyDraft(e.target.value)}
                      type="password" autoComplete="off" spellCheck={false} aria-label="Custom endpoint key"
                      placeholder={hasKey && sameServer(draft, settings?.custom.url) ? "Key saved · type to replace" : "Key (optional)"} />
                  )}
                  <button type="submit" className="btn-quiet text-[12px]" disabled={busy || (isKey && !draft.trim())}>{busy ? "Checking…" : "Save"}</button>
                  {(isKey || isCustom) && hasKey && !keyView?.keyFromEnv && (
                    <button type="button" className="btn-quiet text-[12px] text-muted" disabled={busy} onClick={() => setRemovingKey(id)}>Remove key</button>
                  )}
                  {!isKey && !isCustom && customUrl && (
                    <button type="button" className="btn-quiet text-[12px] text-muted" disabled={busy} onClick={() => void save({ provider: id, url: null })}>Use default</button>
                  )}
                  <button type="button" className="btn-quiet text-[12px] text-muted" disabled={busy} onClick={cancel}>Cancel</button>
                  {isKey && keyView?.keyFromEnv && <p className="w-full text-[12px] text-dim">Using {KEY_ENV[id]} from your environment until you save one here.</p>}
                  {!isKey && !isCustom && <p className="w-full text-[12px] text-dim">Leave empty for {PROVIDER_DEFAULT_URL[id]}.</p>}
                  {isKey && <p className="w-full text-[12px] text-dim">It speaks Anthropic’s API, so Claude Code runs the edit on it with the key you save here.</p>}
                  {isCustom && settings?.custom.urlFromEnv && <p className="w-full text-[12px] text-dim">Using SCARLET_CUSTOM_URL from your environment until you save an address here.</p>}
                  {isCustom && settings?.custom.keyFromEnv && <p className="w-full text-[12px] text-dim">Using SCARLET_CUSTOM_API_KEY from your environment until you save a key here.</p>}
                  {isCustom && <p className="w-full text-[12px] text-dim">It needs Anthropic’s /v1/messages and a model list at /v1/models. The key is sent to it and nowhere else. Leave the address empty to stop using it.</p>}
                </form>
              )}
            </li>
          );
        })}
      </ul>
      {error && <InlineError>{error}</InlineError>}
      <ConfirmDialog open={removingKey !== null} onClose={() => setRemovingKey(null)}
        onConfirm={() => { if (removingKey) void save({ provider: removingKey, apiKey: null }); }}
        title={removingKey === "custom" ? "Remove your custom endpoint’s key?" : removingKey ? `Remove your ${AGENT_LABEL[removingKey]} key?` : "Remove your key?"} confirmLabel="Remove key" danger
        body={removingKey === "custom"
          ? "Scarlet forgets the key saved on this computer. A server that needs one stops offering its models until you add it again."
          : `Scarlet forgets the key saved on this computer, and ${removingKey ? AGENT_LABEL[removingKey] : "its"} models leave the model selector until you add one again.`} />
    </section>
  );
}
