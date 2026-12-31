import { create } from "zustand";
import { AGENT_LABEL, agentCapabilities, compareVersions, CUSTOM_MODEL_HARNESS, isAgentConfiguredOnHost, type AgentAvailability, type AgentHost, type AgentId, type ModelOptions, type ServerSettings, type SubscriptionQuota } from "@scarlet/shared";
import { activeDevice, errorMessage, IS_MOCK, localApi } from "../lib/client";
import { readSettings, saveSettings } from "../lib/settingsSaves";
import { computerApi, sameComputer, showsThisComputer } from "../lib/computerApi";
import { desktop, isDesktop } from "../lib/desktop";
import { changedDuringLoad } from "./changedDuringLoad";
import { useModelPreferences } from "./modelPicker";

export type ComputerModelSettings = Partial<Pick<ServerSettings, "listening" | "watching" | "imageGeneration" | "taskModels">>;

interface HostsState {
  hosts: AgentHost[];
  modelSettings: ComputerModelSettings | null;
  customOpenaiModels: string[];
  customClaudeModels: string[];
  customGeminiModels: string[];
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
  refreshingModels: boolean;
  refreshingQuota: boolean;
  load(): Promise<void>;
  loadModelSettings(): Promise<void>;
  refreshModels(): Promise<void>;
  refreshQuota(opts?: { force?: boolean }): Promise<void>;
  apply(host: AgentHost): void;
  applyModelSettings(settings: ComputerModelSettings): void;
}

/** Hosts the socket reported while a read of the list was on its way: they are newer than that read. */
const reports = changedDuringLoad<AgentHost>();
/** Reads overlap (a refresh while the first read is out): the latest one started says how the list stands, and an older one finishing late changes nothing once a newer one has. */
let started = 0;
let shown = 0;
/** A failed read tries again by itself a few times, so one hiccup at launch doesn't leave the Model row connecting. */
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
/** Fallback re-checks when a remote computer answers mid-startup (before its desktop host finishes scanning assistants). */
const STARTUP_RETRY_MS = [2_000, 4_000, 8_000, 15_000];
let retries = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let startupRetries = 0;
let startupRetryTimer: ReturnType<typeof setTimeout> | undefined;
let pendingRefresh: Promise<void> | undefined;
let pendingQuotaRefresh: Promise<void> | undefined;
let pendingQuotaForced = false;
let queuedForcedQuotaRefresh: Promise<void> | undefined;

function clearStartupRetry(reset = false) {
  clearTimeout(startupRetryTimer);
  startupRetryTimer = undefined;
  if (reset) startupRetries = 0;
}

const isLinkedHost = (host: Pick<AgentHost, "id">) => host.id.startsWith("linked_");

/** Keep this computer's own hosts ahead of shared linked hosts without reordering either group. */
export function orderHosts(hosts: readonly AgentHost[]): AgentHost[] {
  const local: AgentHost[] = [];
  const linked: AgentHost[] = [];
  for (const host of hosts) (isLinkedHost(host) ? linked : local).push(host);
  return [...local, ...linked];
}

/** Update an existing host in place (or append it when new) while keeping local hosts first. */
export function upsertHost(hosts: readonly AgentHost[], host: AgentHost): AgentHost[] {
  const index = hosts.findIndex((h) => h.id === host.id);
  const next = index >= 0 ? hosts.map((h, i) => (i === index ? host : h)) : [...hosts, host];
  return orderHosts(next);
}

/** Migrate legacy hidden alias keys on this computer to the concrete version they currently resolve to. */
function pinLocalHiddenAliases(hosts: readonly AgentHost[]) {
  if (activeDevice && !showsThisComputer()) return;
  const resolved = new Map<string, Set<string>>();
  for (const host of hosts) {
    if (!host.online) continue;
    for (const agent of host.agents) {
      if (!isAgentConfiguredOnHost(agent)) continue;
      for (const id of agent.models ?? []) {
        const target = agent.modelOptions?.[id]?.resolvedModel;
        if (!target) continue;
        const key = `${agent.id}:${id}`;
        let set = resolved.get(key);
        if (!set) {
          set = new Set();
          resolved.set(key, set);
        }
        set.add(target);
      }
    }
  }
  if (!resolved.size) return;
  useModelPreferences.getState().pinHiddenVersions(
    Object.fromEntries([...resolved].map(([key, ids]) => [key, [...ids]])),
  );
}

function remoteHostStarting(
  hosts: AgentHost[],
  state: Pick<HostsState, "customOpenaiModels" | "customClaudeModels" | "customGeminiModels">,
) {
  if (!activeDevice || showsThisComputer()) return false;
  if (onlineAgents(hosts, state.customOpenaiModels, state.customClaudeModels, state.customGeminiModels).length > 0) return false;
  return hosts.some((h) => h.online && h.agents.length === 0)
    || hosts.some((h) => !h.online && h.agents.some(isConfiguredAgent));
}

export const useHostsStore = create<HostsState>((set, get) => {
  let settingsReadId = 0;
  async function loadHosts(fromStartupRetry = false) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    clearStartupRetry(!fromStartupRetry);
    // A list already read stays ready while it is read again, so what waits on it doesn't close and reopen.
    if (get().status !== "ready") set({ status: "loading" });
    const read = reports.begin();
    const seq = ++started;
    const current = sameComputer();
    const settingsRead = get().loadModelSettings();
    try {
      const { hosts } = await computerApi().hosts();
      if (seq < shown || !current()) return;
      shown = seq;
      retries = 0;
      const merged = orderHosts(read.merge(hosts));
      set({ hosts: merged, status: "ready", error: null });
      pinLocalHiddenAliases(merged);
      if (remoteHostStarting(merged, get())) {
        const wait = STARTUP_RETRY_MS[startupRetries++];
        if (wait !== undefined) {
          startupRetryTimer = setTimeout(() => {
            startupRetryTimer = undefined;
            if (current() && get().status === "ready") void loadHosts(true);
          }, wait);
        }
      } else {
        clearStartupRetry(true);
      }
    } catch (err) {
      // Only the latest read's failure is the list's: an older one's is stale, and a newer one is still on its way.
      if (seq !== started || !current()) return;
      set({ status: "error", error: errorMessage(err) });
      const wait = RETRY_MS[retries++];
      if (wait !== undefined) retryTimer = setTimeout(() => { retryTimer = undefined; if (get().status === "error") void loadHosts(false); }, wait);
    } finally {
      read.end();
      await settingsRead;
    }
  }

  return {
  hosts: [],
  modelSettings: null,
  customOpenaiModels: [],
  customClaudeModels: [],
  customGeminiModels: [],
  status: "idle",
  error: null,
  refreshingModels: false,
  refreshingQuota: false,
  load() {
    return loadHosts(false);
  },
  async loadModelSettings() {
    const id = ++settingsReadId;
    const current = sameComputer();
    // An older host scan or picker read must not bring back warnings after a refresh or a saved change.
    try {
      const prefs = useModelPreferences.getState();
      const { settings } = await readSettings();
      if (!current() || id !== settingsReadId || !settings) return;
      get().applyModelSettings(settings);
      // Only this desktop owns its cached default. Never import it into a remote project's engine.
      if (activeDevice && !showsThisComputer()) return;
      const cached = prefs.defaultProjectModel;
      if (useModelPreferences.getState().defaultProjectModel !== cached) return;
      if (settings.defaultProjectModel) {
        prefs.setDefaultProjectModel(settings.defaultProjectModel);
      } else if (cached) {
        const saved = await saveSettings({ initialProjectModel: cached });
        if (current() && useModelPreferences.getState().defaultProjectModel === cached && saved.settings.defaultProjectModel) {
          prefs.setDefaultProjectModel(saved.settings.defaultProjectModel);
        }
      }
    } catch { /* Keep the last known choices if the computer did not answer. */ }
  },
  refreshModels() {
    if (pendingRefresh) return pendingRefresh;
    set({ refreshingModels: true });
    pendingRefresh = (async () => {
      let hostError: string | null = null;
      const remote = Boolean(activeDevice) && !showsThisComputer();
      if (!IS_MOCK && isDesktop()) {
        // Ask online same-account linked computers (including Scarlet Servers) to re-scan their CLIs too.
        void localApi().refreshHosts({ local: false, peers: true, ...(remote && activeDevice && { peerId: activeDevice }) }).catch(() => {});
      }
      if (!IS_MOCK && !remote) {
        const host = await desktop.hostRefreshAgents();
        hostError = host.error;
        const { customOpenaiModels, customClaudeModels, customGeminiModels } = await desktop.info();
        set({
          customOpenaiModels: customOpenaiModels ?? [],
          customClaudeModels: customClaudeModels ?? [],
          customGeminiModels: customGeminiModels ?? [],
        });
      }
      // A provider can fail while other providers publish new models.
      await get().load();
      const error = hostError ?? get().error;
      if (error) throw new Error(error);
    })().finally(() => {
      pendingRefresh = undefined;
      set({ refreshingModels: false });
    });
    return pendingRefresh;
  },
  refreshQuota(opts) {
    if (IS_MOCK) return Promise.resolve();
    const force = Boolean(opts?.force);
    if (pendingQuotaRefresh) {
      if (!force || pendingQuotaForced) return pendingQuotaRefresh;
      if (queuedForcedQuotaRefresh) return queuedForcedQuotaRefresh;
      const queued = pendingQuotaRefresh.then(() => {
        queuedForcedQuotaRefresh = undefined;
        return get().refreshQuota({ force: true });
      });
      queuedForcedQuotaRefresh = queued;
      return queued;
    }
    pendingQuotaForced = force;
    set({ refreshingQuota: true });
    pendingQuotaRefresh = (async () => {
      try {
        const remote = Boolean(activeDevice) && !showsThisComputer();
        if (isDesktop() && !remote) {
          const status = await desktop.hostRefreshQuota(force);
          if (status?.hostId && Array.isArray(status.agents)) {
            const hosts = get().hosts;
            if (hosts.some((h) => h.id === status.hostId)) {
              set({
                hosts: hosts.map((h) => (h.id === status.hostId ? { ...h, agents: status.agents } : h)),
              });
            }
          }
        } else {
          await computerApi().refreshHostQuota(force);
        }
      } catch {
        // Quota refresh is strictly best-effort and never blocks or errors the picker.
      }
    })().finally(() => {
      pendingQuotaRefresh = undefined;
      pendingQuotaForced = false;
      if (!queuedForcedQuotaRefresh) set({ refreshingQuota: false });
    });
    return pendingQuotaRefresh;
  },
  apply(host) {
    reports.set(host.id, host);
    const next = upsertHost(get().hosts, host);
    set({ hosts: next });
    pinLocalHiddenAliases(next);
    if (!remoteHostStarting(next, get())) clearStartupRetry(true);
  },
  applyModelSettings(settings) {
    settingsReadId++;
    set({
      modelSettings: {
        listening: settings.listening,
        watching: settings.watching,
        imageGeneration: settings.imageGeneration,
        taskModels: settings.taskModels,
      },
    });
  },
  };
});

export interface OnlineAgent {
  id: AgentId;
  models: string[];
  modelLabels: Record<string, { name: string; custom: boolean }>;
  modelOptions: Record<string, (ModelOptions | undefined)[]>;
  defaultModel?: string;
  hostNames: string[];
  auth?: AgentAvailability["auth"];
  plan?: string;
  quota?: SubscriptionQuota;
}

// Gemini can be installed while its sign-in check is still inconclusive. That status
// must leave the Google button (and any code entry in progress) in place.
export const isConfiguredAgent = (agent: AgentAvailability) =>
  isAgentConfiguredOnHost(agent) && (agent.id !== "gemini" || agent.loggedIn === true);

function isNewerQuota(next: SubscriptionQuota, prev?: SubscriptionQuota): boolean {
  if (!prev) return true;
  const nextMs = Date.parse(next.fetchedAt);
  const prevMs = Date.parse(prev.fetchedAt);
  if (!Number.isFinite(nextMs)) return false;
  if (!Number.isFinite(prevMs)) return true;
  return nextMs >= prevMs;
}

/** Agents that are installed and logged in on at least one online host. */
export function onlineAgents(
  hosts: AgentHost[],
  customOpenaiModels: readonly string[] = [],
  customClaudeModels: readonly string[] = [],
  customGeminiModels: readonly string[] = [],
): OnlineAgent[] {
  // Every model a CLI offers is listed, including ones its own picker hides.
  const customModels = { openai: customOpenaiModels, claude: customClaudeModels, gemini: customGeminiModels };
  const map = new Map<AgentId, OnlineAgent>();
  const labelSource = new Map<string, { linked: boolean; version?: string }>();
  for (const h of orderHosts(hosts)) {
    if (!h.online) continue;
    const linked = isLinkedHost(h);
    for (const a of h.agents) {
      // Hosts can advertise models without a login flag. Keep those models selectable,
      // but don't use an advertised catalog as confirmation of a new Google sign-in.
      if (!isAgentConfiguredOnHost(a)) continue;
      const cur: OnlineAgent = map.get(a.id) ?? { id: a.id, models: [], modelLabels: Object.create(null), modelOptions: Object.create(null), hostNames: [] };
      for (const id of a.models ?? []) {
        const label = a.modelLabels?.[id] ?? id;
        const custom = (Object.keys(CUSTOM_MODEL_HARNESS) as (keyof typeof CUSTOM_MODEL_HARNESS)[])
          .some(maker => CUSTOM_MODEL_HARNESS[maker] === a.id && customModels[maker].includes(id));
        if (!cur.models.includes(id)) cur.models.push(id);
        const sourceKey = `${a.id}:${id}`;
        const prev = labelSource.get(sourceKey);
        const newerLinked = Boolean(prev?.linked && linked && a.version && (!prev.version || compareVersions(a.version, prev.version) === 1));
        if (!cur.modelLabels[id] || newerLinked) {
          cur.modelLabels[id] = { name: label, custom: cur.modelLabels[id]?.custom || custom };
          labelSource.set(sourceKey, { linked, version: a.version });
        } else if (custom && !cur.modelLabels[id]!.custom) {
          cur.modelLabels[id] = { ...cur.modelLabels[id]!, custom: true };
        }
        (cur.modelOptions[id] ??= []).push(a.modelOptions?.[id]);
      }
      // Either the CLI advertised its default or the host confirmed sign-in without a named catalog.
      if (agentCapabilities(a.id).unlistedDefault && !a.models?.length && (a.loggedIn || a.modelOptions?.[""] || a.modelLabels?.[""])) {
        // With no model in the request, the host uses its configured model or the CLI default.
        const model = a.model ?? "";
        const label = a.modelLabels?.[model];
        if (label) cur.modelLabels[""] ??= { name: label, custom: false };
        (cur.modelOptions[""] ??= []).push(a.modelOptions?.[model]);
      }
      if (a.model && cur.models.includes(a.model)) cur.defaultModel ??= a.model;
      if (a.auth === "subscription") cur.auth = "subscription";
      else if (a.auth && !cur.auth) cur.auth = a.auth;
      if (a.auth !== "api_key") {
        const plan = a.plan ?? a.quota?.plan;
        if (plan && !cur.plan) cur.plan = plan;
        if (a.quota && isNewerQuota(a.quota, cur.quota)) cur.quota = a.quota;
      }
      cur.hostNames.push(h.name);
      map.set(a.id, cur);
    }
  }
  return [...map.values()];
}

export { AGENT_LABEL };
