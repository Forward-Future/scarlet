import { providerOfModel, type AgentId, type QuotaBucket, type SubscriptionQuota } from "@scarlet/shared";
import { AGENT_LABEL, type OnlineAgent } from "../../stores/hosts";

export const LOW_QUOTA_THRESHOLD = 20;
export const QUOTA_STALE_MS = 60_000;

export type QuotaAgent = OnlineAgent & { quota: SubscriptionQuota };

export interface QuotaSummaryScope {
  agentId?: AgentId;
  model?: string;
}

export function isSubscriptionProvider(agent: Pick<OnlineAgent, "id" | "auth">): boolean {
  return (agent.id === "claude" || agent.id === "codex" || agent.id === "gemini") && agent.auth !== "api_key";
}

function isThirdPartyGeminiBucket(bucket: Pick<QuotaBucket, "id" | "label">): boolean {
  const id = bucket.id.toLowerCase();
  const label = bucket.label.toLowerCase();
  if (id.startsWith("gemini") || label.startsWith("gemini")) return false;
  return id.startsWith("3p") || label.includes("claude") || label.includes("gpt") || label.includes(" · ");
}

export function isThirdPartyGeminiModel(model?: string): boolean {
  if (!model) return false;
  const owner = providerOfModel(model);
  return owner === "claude" || owner === "codex";
}

/**
 * The buckets that represent this provider's own headline quota (or the selected model's pool).
 * Antigravity (`gemini`) can include a separate `Claude/GPT` pool alongside `Gemini Models`;
 * keep that secondary pool out of Gemini's headline percentage unless a Claude/GPT model is selected.
 */
export function summaryBuckets(quota?: SubscriptionQuota, scope?: QuotaSummaryScope): QuotaBucket[] {
  if (!quota || !quota.buckets.length) return [];
  if (scope?.agentId === "gemini") {
    const gemini = quota.buckets.filter((b) => !isThirdPartyGeminiBucket(b));
    const thirdParty = quota.buckets.filter(isThirdPartyGeminiBucket);
    if (isThirdPartyGeminiModel(scope.model) && thirdParty.length > 0) return thirdParty;
    if (gemini.length > 0) return gemini;
  }
  return quota.buckets;
}

export function minRemainingPercent(quota?: SubscriptionQuota, scope?: QuotaSummaryScope): number | undefined {
  if (!quota) return undefined;
  const buckets = summaryBuckets(quota, scope);
  if (buckets.length > 0) return Math.min(...buckets.map((b) => b.remainingPercent));
  return quota.unlimited ? 100 : undefined;
}

export function formatPercent(pct: number): string {
  return `${Math.round(pct)}%`;
}

function shortWindowLabel(bucket: Pick<QuotaBucket, "label" | "window">): string {
  const w = (bucket.window ?? "").toLowerCase();
  const raw = bucket.label.includes(" · ") ? bucket.label.slice(bucket.label.indexOf(" · ") + 3) : bucket.label;
  const lower = raw.toLowerCase();
  if (w === "5h" || lower === "5h" || lower.includes("5-hour") || lower.includes("five hour")) return "5h";
  if (w === "weekly" || w === "7d" || lower === "7d" || lower.includes("weekly")) return "Weekly";
  return raw;
}

/**
 * Hover text for a provider tab or quota button. Names every window in the summary pool so a
 * lower 5-hour or weekly limit is never mistaken for the other window.
 */
export function formatQuotaTooltip(baseLabel: string, quota?: SubscriptionQuota, scope?: QuotaSummaryScope): string {
  if (!quota) return baseLabel;
  const buckets = summaryBuckets(quota, scope);
  if (!buckets.length) {
    return quota.unlimited ? `${baseLabel} · Unlimited` : baseLabel;
  }
  if (buckets.length === 1) {
    const win = shortWindowLabel(buckets[0]!);
    return `${baseLabel} · ${formatPercent(buckets[0]!.remainingPercent)} left${win ? ` (${win})` : ""}`;
  }
  const breakdown = buckets.map((b) => `${shortWindowLabel(b)} ${formatPercent(b.remainingPercent)}`).join(" · ");
  return `${baseLabel} · ${breakdown} left`;
}

/** Whether a cached quota snapshot needs a fresh probe (missing, older than 60 s, or a reset time already passed). */
export function isQuotaStale(quota?: SubscriptionQuota, nowMs = Date.now()): boolean {
  if (!quota) return true;
  const fetchedMs = Date.parse(quota.fetchedAt);
  if (!Number.isFinite(fetchedMs) || nowMs - fetchedMs >= QUOTA_STALE_MS) return true;
  return quota.buckets.some((b) => {
    if (!b.resetsAt) return false;
    const resetMs = Date.parse(b.resetsAt);
    return Number.isFinite(resetMs) && resetMs > 0 && resetMs <= nowMs;
  });
}

export function formatResetCountdown(resetsAt?: string, nowMs = Date.now()): string | undefined {
  if (!resetsAt) return undefined;
  const ms = Date.parse(resetsAt);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  const diffMins = Math.round((ms - nowMs) / 60_000);
  if (diffMins <= 0) return "soon";
  if (diffMins < 60) return `${diffMins}m`;
  if (diffMins < 24 * 60) {
    const h = Math.floor(diffMins / 60);
    const m = diffMins % 60;
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(diffMins / 1440);
  const h = Math.floor((diffMins % 1440) / 60);
  return h ? `${d}d ${h}h` : `${d}d`;
}

export function formatRelativeAge(iso?: string, nowMs = Date.now()): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  const diffSec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (diffSec < 45) return "just now";
  if (diffSec < 3600) return `${Math.max(1, Math.round(diffSec / 60))}m ago`;
  if (diffSec < 86_400) return `${Math.round(diffSec / 3600)}h ago`;
  return `${Math.round(diffSec / 86_400)}d ago`;
}

/** The provider's name without its tool suffix, like "Claude" for Claude Code. */
export function providerShortName(id: AgentId): string {
  return AGENT_LABEL[id]?.replace(/ (Code|CLI)$/, "") ?? id;
}

/**
 * Shared subscription-quota summary for every model selector's dock: the subscription providers (for stale-while-revalidate
 * refresh), the ones carrying a quota snapshot (for `QuotaDetails`), and the active pill label/tooltip/warning state.
 */
export function summarizeQuota(
  agents: readonly OnlineAgent[],
  selected?: { agent: AgentId; model?: string } | null,
) {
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
  const remaining = activeQuotaProvider?.quota.unlimited && !activeQuotaProvider.quota.buckets.length
    ? "Unlimited"
    : activeQuotaMin !== undefined
      ? `${formatPercent(activeQuotaMin)} left`
      : undefined;
  // A model using an API key or a local server may be showing a different subscription's quota.
  const quotaPillText = remaining && activeQuotaProvider?.id !== selected?.agent
    ? `${activeQuotaLabel} ${remaining}`
    : remaining;
  return {
    subscriptionAgents,
    quotaProviders,
    activeQuotaLow,
    activeQuotaTitle,
    quotaPillText,
  };
}
