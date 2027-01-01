/**
 * One-click sign-in for Claude Code, Codex, and Gemini with the user's own subscription
 * (Claude Pro/Max, ChatGPT plan, Google AI). Desktop only: the app runs the CLI's login
 * flow, opens the browser, and refreshes the agent list when it's done.
 * In a plain browser the row explains the terminal command instead.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { create } from "zustand";
import type { recordOnboarding } from "../../lib/onboarding";
import { highestVersion, isVersionAtLeast, type AgentAvailability, type ComputerProviderUpdates } from "@scarlet/shared";
import { desktop, isDesktop, type AgentLoginStatus, type HostStatus } from "../../lib/desktop";
import { errorMessage, IS_MOCK } from "../../lib/client";
import { devicesAvailable } from "../../lib/linkedDevices";
import {
  formatComputerNames,
  linkedProviderOffers,
  linkedProviderUpdating,
  runRemoteProviderUpdate,
  useOtherComputersProviderUpdates,
  type LinkedProviderOffer,
  type RemoteProviderUpdateSummary,
} from "../../lib/otherComputersProviderUpdates";
import { AGENT_LABEL, isConfiguredAgent, useHostsStore } from "../../stores/hosts";
import { InlineError, Spinner } from "../ui/primitives";
import { followDesktop } from "./followDesktop";
import { useUiStore } from "../../stores/ui";
import { useModelPreferences } from "../../stores/modelPicker";

type SignInAgent = "claude" | "codex" | "gemini";

export const SIGN_IN_ORDER: readonly SignInAgent[] = ["claude", "codex", "gemini"];
export const KEY_PROVIDER = { claude: "Anthropic", codex: "OpenAI", gemini: "Google" };

const SIGN_IN: Record<SignInAgent, { button: string; plan: string }> = {
  claude: { button: "Sign in with Claude", plan: "Claude Pro or Max" },
  codex: { button: "Sign in with ChatGPT", plan: "ChatGPT" },
  gemini: { button: "Sign in with Google", plan: "Google AI" },
};

/** What a sign-in button says on hover. */
const signInTitle = (id: SignInAgent) => `Uses your ${SIGN_IN[id].plan} subscription; opens your browser`;

export function canSignIn(id: string): id is SignInAgent {
  return id === "claude" || id === "codex" || id === "gemini";
}

/** What the agent is signed in with, in words. */
export function authLabel(a: AgentAvailability): string {
  if (!a.installed) return "Not installed";
  if (!isConfiguredAgent(a)) return "Not signed in";
  if (a.auth === "subscription") return a.plan ? `${capitalize(a.plan)} subscription` : "Subscription";
  if (a.auth === "api_key") return "API key (pay per use)";
  return "Signed in";
}

function capitalize(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// The first screen can close (including when opening the sample) before the desktop process
// reports its result. Follow only this login, even if a different account signs in meanwhile.
const watching = new Map<string, () => void>();
function followFirstLogin(agent: SignInAgent, progress: typeof recordOnboarding) {
  progress("sign_in_waiting");
  const stop = followDesktop<AgentLoginStatus>(
    on => desktop.onAgentLogin(s => { if (s.agent === agent) on(s); }),
    () => desktop.agentLoginStatus(agent),
    s => {
      if (s.state === "waiting") return;
      // The catalog may arrive later. Remember the plan, leaving its model up to the live picker.
      if (s.state === "done") {
        const ui = useUiStore.getState();
        if (!ui.agentSelected && !useModelPreferences.getState().defaultProjectModel) ui.setAgent({ agent });
      }
      if (s.state === "failed") {
        progress("sign_in_failed", { provider: agent, failureReason: s.failureReason ?? "process_exit" });
      } else {
        progress(s.state === "done" ? "signed_in" : "cancelled");
      }
      dispose();
    },
  );
  // The desktop process times out after ten minutes. Also release the listener if its last report was lost.
  const timer = setTimeout(dispose, 11 * 60_000);
  function dispose() {
    clearTimeout(timer);
    stop();
    watching.delete(agent);
  }
  watching.set(agent, dispose);
}

/** Track (and drive) the desktop sign-in flow for one agent. */
function useAgentLogin(agent: SignInAgent, progress?: typeof recordOnboarding) {
  const [status, setStatus] = useState<AgentLoginStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef<Promise<AgentLoginStatus> | null>(null);

  useEffect(() => {
    setError(null);
    if (!isDesktop()) return;
    return followDesktop<AgentLoginStatus>(
      on => desktop.onAgentLogin(s => {
        if (s.agent === agent) on(s);
      }),
      async () => {
        // A quick failure can arrive before the desktop subscription finishes. Only recover
        // a terminal result for a sign-in started here, never one left over from another visit.
        const started = attempt.current;
        if (started) await started;
        const latest = await desktop.agentLoginStatus(agent);
        return latest?.state === "waiting" || (started && attempt.current === started) ? latest : null;
      },
      s => {
        setStatus(s);
        if (s.state !== "waiting") attempt.current = null;
        if (s.state === "done") void useHostsStore.getState().load();
      },
    );
  }, [agent]);

  return {
    status,
    // While it waits, a message is the CLI's answer to a pasted code it couldn't use.
    error: error ?? (status?.state === "failed" ? status.message ?? "Sign-in failed" : status?.state === "waiting" ? status.message ?? null : null),
    waiting: status?.state === "waiting",
    async start() {
      setError(null);
      try {
        const starting: AgentLoginStatus = { agent, state: "waiting", acceptsCode: false };
        setStatus(starting);
        watching.get(agent)?.();
        attempt.current = desktop.agentLoginStart(agent);
        const initial = await attempt.current;
        // The desktop may already have sent a newer URL or a terminal result.
        setStatus(current => current === starting ? initial : current);
        if (progress) followFirstLogin(agent, progress);
      } catch (e) {
        attempt.current = null;
        progress?.("sign_in_failed", { provider: agent, failureReason: "start" });
        setStatus(null);
        setError(errorMessage(e));
      }
    },
    async cancel() {
      try {
        // The row is already visible while the desktop is still creating the session.
        const started = attempt.current;
        if (started) {
          await started;
          if (attempt.current !== started) return;
        }
        await desktop.agentLoginCancel(agent);
      } catch (e) {
        // The app couldn't be told to stop, so it reports nothing either. The row goes back to its button and says
        // why, instead of waiting on a sign-in nobody is finishing.
        setStatus(null);
        setError(errorMessage(e));
      }
    },
    async submitCode(code: string) {
      setError(null);
      try {
        await desktop.agentLoginCode(agent, code);
      } catch (e) {
        setError(errorMessage(e));
      }
    },
  };
}

/** Opens the Node.js download page, which Claude Code and Codex need to install. */
function GetNodeButton({ onError }: { onError(message: string): void }) {
  return <button type="button" className="underline" onClick={() => void desktop.openUrl("https://nodejs.org/en/download").catch(e => onError(errorMessage(e)))}>Get Node.js</button>;
}

type Install = { running?: boolean; needsNode?: boolean; error?: string };

// A download can take most of an hour on a slow connection. The editor may leave the page that started it, so every page
// that offers this install shows how the one under way, or the last one, stands.
const useInstalls = create<Partial<Record<SignInAgent, Install>>>(() => ({}));

async function installAgent(agent: SignInAgent): Promise<Install> {
  const report = (install: Install) => {
    useInstalls.setState({ [agent]: install });
    return install;
  };
  report({ running: true });
  try {
    return report({ needsNode: await desktop.agentInstall(agent) === "needsNode" });
  } catch (e) {
    return report({ error: errorMessage(e) });
  }
}

function InstallAgent({ agent }: { agent: SignInAgent }) {
  const { running, needsNode, error } = useInstalls(s => s[agent]) ?? {};
  const [linkError, setLinkError] = useState("");

  return (
    <div className="space-y-1 text-[12px] min-w-0 max-w-full">
      {needsNode && <p>Install Node.js LTS, then return here to finish.
        {" "}<GetNodeButton onError={setLinkError} />
      </p>}
      <button type="button" className="btn-ghost" disabled={running} onClick={() => { setLinkError(""); void installAgent(agent); }}>
        {running ? <><Spinner className="size-3" /> Installing…</> : `Install ${AGENT_LABEL[agent]}`}
      </button>
      <InlineError>{linkError || error}</InlineError>
    </div>
  );
}

export interface ProviderUpdateOffer {
  id: SignInAgent;
  agent: AgentAvailability;
  localVersion?: string;
  linked: LinkedProviderOffer[];
  targetVersion: string;
  updateLocal: boolean;
}

type UpdateResult = { done?: string; error?: string };
type UpdateQueue = {
  individual: SignInAgent[];
  pending: SignInAgent[];
  total: number;
  localBusy: Partial<Record<SignInAgent, boolean>>;
  waitingRemote: Partial<Record<SignInAgent, string[]>>;
  results: Partial<Record<SignInAgent, UpdateResult>>;
};

// Individual updates run independently. Only “Update all” queues its offers in order.
// Keep both across the picker and Settings, even when the editor closes either one.
const useUpdateQueue = create<UpdateQueue>(() => ({ individual: [], pending: [], total: 0, localBusy: {}, waitingRemote: {}, results: {} }));

/** Whether a provider currently has an update running or queued from this window. */
export function useActiveProviderUpdates(): ReadonlySet<SignInAgent> {
  const individual = useUpdateQueue(s => s.individual);
  const pending = useUpdateQueue(s => s.pending);
  return new Set([...individual, ...pending]);
}

/** Combined update offer for `agent` across this computer and same-account linked computers. */
export function providerUpdateOffer(agent: AgentAvailability, computers: readonly ComputerProviderUpdates[]): ProviderUpdateOffer | null {
  if (!canSignIn(agent.id)) return null;
  const id = agent.id;
  const localVersion = agent.installed ? agent.latestVersion : undefined;
  const linked = linkedProviderOffers(computers, id);
  const versions = [localVersion, ...linked.map(c => c.latestVersion)].filter((v): v is string => !!v);
  const targetVersion = highestVersion(versions);
  if (!targetVersion) return null;
  const updateLocal = Boolean(localVersion) || (agent.installed && !!agent.version && !isVersionAtLeast(agent.version, targetVersion));
  return { id, agent, localVersion, linked, targetVersion, updateLocal };
}

function summarizeProviderUpdate(
  versionBefore: string | undefined,
  local: { ran: false } | { ran: true; after: string | null } | { ran: true; error: string },
  remote: RemoteProviderUpdateSummary,
): UpdateResult {
  const hasRemote = remote.updated.length > 0 || remote.current.length > 0 || remote.issues.length > 0;
  const localUpdated = local.ran && !("error" in local) && Boolean(local.after && local.after !== versionBefore);
  const localCurrent = local.ran && !("error" in local) && !localUpdated;
  const localError = local.ran && "error" in local ? local.error : undefined;

  let done: string | undefined;
  if (localUpdated && remote.updated.length > 0) {
    done = `Updated to ${(local as { after: string }).after} on ${1 + remote.updated.length} computers`;
  } else if (localUpdated) {
    done = `Updated to ${(local as { after: string }).after}`;
  } else if (remote.updated.length > 0) {
    done = `Updated on ${formatComputerNames(remote.updated)}`;
  } else if (localCurrent || remote.current.length > 0) {
    done = "Already up to date";
  }

  const errors: string[] = [];
  if (localError) errors.push(hasRemote ? `This computer: ${localError}` : localError);
  for (const issue of remote.issues) errors.push(`${issue.name}: ${issue.error}`);
  return { ...(done && { done }), ...(errors.length > 0 && { error: errors.join(" ") }) };
}

const NO_REMOTE: RemoteProviderUpdateSummary = { updated: [], current: [], issues: [] };

async function updateProviders(agents: ProviderUpdateOffer[]) {
  const { individual, pending } = useUpdateQueue.getState();
  // Reserve the offers synchronously so a double click or another view can't start the same update.
  const offers = agents.filter(a => !individual.includes(a.id) && !pending.includes(a.id));
  if (!offers.length) return;
  const batch = offers.length > 1;
  if (batch) {
    if (pending.length) return;
    useUpdateQueue.setState({ pending: offers.map(a => a.id), total: offers.length });
  } else {
    useUpdateQueue.setState({ individual: [...individual, offers[0]!.id] });
  }
  for (const { id, agent, targetVersion, updateLocal } of offers) {
    useUpdateQueue.setState(state => ({
      localBusy: { ...state.localBusy, [id]: updateLocal },
      waitingRemote: { ...state.waitingRemote, [id]: [] },
    }));
    const runLocal = async (): Promise<{ ran: false } | { ran: true; after: string | null } | { ran: true; error: string }> => {
      if (!updateLocal) return { ran: false };
      try {
        return { ran: true, after: await desktop.agentUpdate(id) };
      } catch (e) {
        return { ran: true, error: errorMessage(e) };
      } finally {
        useUpdateQueue.setState(state => ({ localBusy: { ...state.localBusy, [id]: false } }));
      }
    };
    const [local, remote] = devicesAvailable
      ? await Promise.all([
          runLocal(),
          runRemoteProviderUpdate(id, targetVersion, names => {
            useUpdateQueue.setState(state => ({ waitingRemote: { ...state.waitingRemote, [id]: names } }));
          }),
        ])
      : [await runLocal(), NO_REMOTE];
    const result = summarizeProviderUpdate(agent.version, local, remote);
    useUpdateQueue.setState(({ individual, pending, localBusy, waitingRemote, results }) => {
      const nextLocal = { ...localBusy };
      const nextWaiting = { ...waitingRemote };
      delete nextLocal[id];
      delete nextWaiting[id];
      return {
        individual: individual.filter(other => other !== id),
        pending: pending.filter(other => other !== id),
        localBusy: nextLocal,
        waitingRemote: nextWaiting,
        results: { ...results, [id]: result },
      };
    });
  }
}

export function UpdateAllProviders({ agents }: { agents: AgentAvailability[] }) {
  const { individual, pending, total } = useUpdateQueue();
  const computers = useOtherComputersProviderUpdates();
  const available = agents
    .map(agent => providerUpdateOffer(agent, computers))
    .filter((offer): offer is ProviderUpdateOffer =>
      offer !== null && !individual.includes(offer.id) && linkedProviderUpdating(computers, offer.id).length === 0,
    );
  if (pending.length) {
    return <span className="px-3 text-[12px] text-muted" role="status">Updating {total - pending.length + 1} of {total}…</span>;
  }
  if (available.length < 2) return null;
  return (
    <button type="button" className="btn-quiet py-0.5"
      onClick={() => void updateProviders(available)}>Update all</button>
  );
}

/** Show the result on the row that received it, without replaying old messages when Settings reopens. */
export function AgentUpdate({ agent, compact = false }: { agent: AgentAvailability; compact?: boolean }) {
  const { individual, pending, localBusy, waitingRemote, results } = useUpdateQueue();
  const [previous] = useState(results);
  const computers = useOtherComputersProviderUpdates();
  if (!isDesktop() || IS_MOCK || !canSignIn(agent.id)) return null;
  const id = agent.id;
  const offer = providerUpdateOffer(agent, computers);
  const remoteBusy = linkedProviderUpdating(computers, id);
  const position = pending.indexOf(id);
  if (position > 0) return <span className="text-[12px] text-muted" role="status">Queued</span>;
  const busy = position === 0 || individual.includes(id);
  const waiting = waitingRemote[id]?.length ? waitingRemote[id]! : remoteBusy;
  const isLocalBusy = Boolean(localBusy[id]);
  const active = busy || waiting.length > 0;
  const result = results[id];
  const { done, error } = !active && result && result !== previous[id] ? result : {};
  if (!agent.installed && !offer && !active && !done && !error) return null;
  const update = () => {
    if (offer) void updateProviders([offer]);
  };

  const where = offer?.linked.length ? formatComputerNames(offer.linked.map(c => c.name)) : "";
  const title = offer?.localVersion
    ? [agent.version && `${AGENT_LABEL[id]} ${agent.version} is installed`, where && `also available on ${where}`].filter(Boolean).join("; ") || undefined
    : where ? `Available on ${where}` : agent.version && `${AGENT_LABEL[id]} ${agent.version} is installed`;
  const note = offer?.localVersion
    ? where ? `Version ${offer.targetVersion} is available · also on ${where}` : `Version ${offer.targetVersion} is available`
    : offer ? `Version ${offer.targetVersion} is available on ${where}` : "";

  if (compact) {
    const busyLabel = isLocalBusy || !waiting.length ? "Updating…" : `Updating ${formatComputerNames(waiting)}…`;
    const control = active
      ? <span className="flex items-center gap-1.5 text-[12px] text-muted" role="status"><Spinner className="size-3" /> {busyLabel}</span>
      : offer
        ? <button type="button" className="btn-quiet rounded-[5px] px-2 py-1 text-[12px] text-ok hover:bg-ok/12 hover:text-ok" title={title} onClick={update}>Update to {offer.targetVersion}</button>
        : <span className="text-[12px] text-muted" role="status">{done}</span>;
    const message = offer && done && error ? `${done}. ${error}` : error;
    return <>{control}{message && <div className="col-span-full min-w-0 wrap-anywhere"><InlineError>{message}</InlineError></div>}</>;
  }
  if (active) {
    const busyLabel = isLocalBusy || !waiting.length ? `Updating ${AGENT_LABEL[id]}…` : `Updating on ${formatComputerNames(waiting)}…`;
    return <div className="flex items-center gap-2 text-[12px] text-muted" role="status"><Spinner className="size-3" /> {busyLabel}</div>;
  }
  return (
    <div className="space-y-1 text-[12px]">
      {offer ? (
        <>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-muted">{note}</span>
            <button type="button" className="btn-quiet py-0.5" title={title} onClick={update}>
              Update
            </button>
          </div>
          {done && error && <div className="text-muted" role="status">{done}</div>}
        </>
      ) : done && <div className="text-muted" role="status">{done}</div>}
      <InlineError>{error}</InlineError>
    </div>
  );
}

/** A sign-in under way: the browser has the next step. Claude and Gemini can hand back a code to paste instead. */
function LoginWaiting({ id, login, compact }: { id: SignInAgent; login: ReturnType<typeof useAgentLogin>; compact: boolean }) {
  const [code, setCode] = useState("");
  const [showCode, setShowCode] = useState(id === "gemini");
  const [openFailed, setOpenFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState("");
  const url = login.status?.url;

  const openPage = () => {
    // Claude's page at this address ends with a code to paste, unlike the one it opened itself.
    if (id === "claude") setShowCode(true);
    setOpenFailed(false);
    setCopied(false);
    setCopyError("");
    void desktop.openUrl(url!).catch(() => setOpenFailed(true));
  };
  const copyLink = async () => {
    setCopyError("");
    try {
      await navigator.clipboard.writeText(url!);
      setCopied(true);
    } catch {
      setCopyError("Couldn’t copy the link. Cancel and try signing in again.");
    }
  };

  return (
    <div className={`space-y-1.5 min-w-0 max-w-full${compact ? " col-span-full" : ""}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
        <span className="inline-flex items-center gap-2 min-w-0">
          <Spinner className="size-3" />
          <span className="text-muted">Finish signing in in your browser…</span>
        </span>
        {url && !compact && <button className="btn-quiet py-0.5" onClick={openPage}>Open page again</button>}
        <button className="btn-quiet py-0.5" onClick={() => void login.cancel()}>
          Cancel
        </button>
      </div>
      {openFailed && <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <InlineError>Couldn’t open your browser. Copy the link and paste it there.</InlineError>
        <button type="button" className="btn-quiet py-0.5 text-[12px]" onClick={() => void copyLink()}>{copied ? "Copied" : "Copy link"}</button>
      </div>}
      <InlineError>{copyError}</InlineError>
      {showCode && login.status?.acceptsCode && <p className="text-[12px] text-muted">If {signInProvider(id)} shows a code, paste it here.</p>}
      {(!compact || id === "gemini") && login.status?.acceptsCode && (
        showCode ? (
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!code.trim()) return;
              // A code came from the page, so it did open.
              setOpenFailed(false);
              setCopyError("");
              void login.submitCode(code.trim());
            }}
          >
            <input className="field font-mono flex-1 min-w-0 h-8 py-0 placeholder:font-sans placeholder:text-[12px]" aria-label="Authorization code" autoComplete="off" spellCheck={false}
              placeholder={id === "gemini" ? "Authorization code" : "Paste the code from the browser"}
              value={code} onChange={(e) => setCode(e.target.value)} autoFocus />
            <button className="btn-primary" disabled={!code.trim()}>
              Submit
            </button>
          </form>
        ) : (
          <button className="btn-quiet py-0.5 text-[11.5px]" onClick={() => setShowCode(true)}>
            Browser showed a code instead?
          </button>
        )
      )}
      <InlineError>{login.error}</InlineError>
    </div>
  );
}

/**
 * The sign-in control for one agent. `compact` renders just the button, its
 * progress and why a sign-in failed, for menus; the full row adds the fallback
 * link and code box. A menu's row is a grid of the agent's name and this
 * control: the reason is a row of that grid by itself, under both.
 */
export function AgentSignIn({ agent, compact = false }: { agent: AgentAvailability; compact?: boolean }) {
  const id = agent.id as SignInAgent;
  const login = useAgentLogin(id);

  if (!agent.installed) {
    return compact || !isDesktop() || IS_MOCK ? null : <InstallAgent agent={id} />;
  }

  const start = () => void login.start();

  if (login.waiting) return <LoginWaiting id={id} login={login} compact={compact} />;

  const signedIn = isConfiguredAgent(agent) && agent.auth !== "api_key";
  if (signedIn) {
    if (compact) return null;
    return (
      <div className="min-w-0 max-w-full">
        <button type="button" className="btn-quiet py-0.5" title="Open your browser to switch accounts or sign in again" onClick={start}>
          Switch account
        </button>
        <InlineError>{login.error}</InlineError>
      </div>
    );
  }

  const onApiKey = isConfiguredAgent(agent) && agent.auth === "api_key";
  const button = (
    <button className={onApiKey ? "btn-quiet py-0.5" : "btn-primary py-1"} title={signInTitle(id)} onClick={start}>
      {onApiKey && id !== "codex" ? "Use my subscription instead" : SIGN_IN[id].button}
    </button>
  );
  // In a menu the reason has the row's whole width and wraps anywhere. Beside the button it took the width from the
  // agent's name, and what a CLI printed last holds the sign-in address, which has no place to break.
  if (compact) return <>{button}{login.error && <div className="col-span-full min-w-0 wrap-anywhere"><InlineError>{login.error}</InlineError></div>}</>;
  return (
    <div className="space-y-1 min-w-0 max-w-full">
      {button}
      <InlineError>{login.error}</InlineError>
    </div>
  );
}

/**
 * The first screen's button for one agent: one press installs its command-line tool when this computer lacks it, then
 * signs in, so a new editor doesn't meet an Install step first. Claude Code and Codex install with npm, so a computer
 * without Node.js says how to get it.
 */
export function SignInWith({ agent, progress }: { agent: AgentAvailability; progress?: typeof recordOnboarding }) {
  const id = agent.id as SignInAgent;
  const login = useAgentLogin(id, progress);
  const install = useInstalls(s => s[id]);
  const installing = install?.running;
  // Installed since, as from a terminal, what the last try here ran into no longer matters.
  const { needsNode, error } = (!agent.installed && install) || {};
  const [linkError, setLinkError] = useState("");

  const press = async () => {
    setLinkError("");
    progress?.("sign_in_started");
    if (!agent.installed) {
      progress?.("install_started");
      const { needsNode, error } = await installAgent(id);
      if (needsNode) return progress?.("needs_node");
      if (error !== undefined) return progress?.("install_failed");
    }
    void login.start();
  };

  if (login.waiting) return <div className="first-sign-in-waiting"><LoginWaiting id={id} login={login} compact={false} /></div>;
  return (
    <div className="first-sign-in-choice">
      <button type="button" className="btn-ghost" disabled={installing} title={signInTitle(id)} onClick={() => void press()}>
        {installing ? <><Spinner className="size-3" /> Installing {AGENT_LABEL[id]}…</> : SIGN_IN[id].button}
      </button>
      {needsNode && <p className="text-[12px] text-muted">{AGENT_LABEL[id]} needs Node.js. Install it, then press {SIGN_IN[id].button} again.
        {" "}<GetNodeButton onError={setLinkError} />
      </p>}
      <InlineError>{linkError || error || login.error}</InlineError>
    </div>
  );
}

/** Who a configured agent signs in with, as its button says it: Claude, ChatGPT or Google. */
export function signInProvider(id: string): string | undefined {
  return canSignIn(id) ? SIGN_IN[id].button.replace(/^Sign in with /, "") : undefined;
}

// The model picker, composer and account cards all follow the same native host.
// Share its live report only while listening, so a later visit starts with a fresh read.
let localHost: HostStatus | null = null;
let stopHost: (() => void) | undefined;
let hostUnavailable = false;
const hostListeners = new Set<() => void>();
function subscribeHost(listener: () => void) {
  if (!isDesktop()) return () => {};
  hostListeners.add(listener);
  // A later card can retry a failed registration or initial read without closing the editor.
  if (hostUnavailable) {
    stopHost?.();
    stopHost = undefined;
    hostUnavailable = false;
  }
  stopHost ??= followDesktop<HostStatus>(on => desktop.onHostStatus(on), () => desktop.hostStatus(), status => {
    localHost = status;
    hostUnavailable = false;
    for (const notify of hostListeners) notify();
  }, () => { hostUnavailable = true; });
  return () => {
    hostListeners.delete(listener);
    if (hostListeners.size) return;
    stopHost?.();
    stopHost = undefined;
    localHost = null;
    hostUnavailable = false;
  };
}

/** This desktop app's own agent host, live (null in a browser or until it reports). */
export function useLocalHost(): HostStatus | null {
  return useSyncExternalStore(subscribeHost, () => localHost, () => null);
}
