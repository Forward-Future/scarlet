import { useEffect, useMemo, useRef, useState } from "react";
import { AgentId, isExtraProvider, modelIdLabel, providerOfModel, type UsageGroup } from "@scarlet/shared";
import { computerChoice } from "../ui/ComputerIcon";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { ReconnectButton } from "./ReconnectButton";
import { usageDay, useComputerUsage } from "./computerUsage";
import { plural, relTime, tokenBreakdown, tokenLabel } from "../../lib/format";
import { AGENT_LABEL, onlineAgents, useHostsStore } from "../../stores/hosts";
import { ProviderIcon } from "../agent/ModelProviders";
import {
  LOW_QUOTA_THRESHOLD,
  formatPercent,
  formatRelativeAge,
  formatResetCountdown,
  isQuotaStale,
  isSubscriptionProvider,
  minRemainingPercent,
  providerShortName,
  type QuotaAgent,
} from "../agent/subscriptionQuota";
import { DotList, Icon, InlineError } from "../ui/primitives";

type BreakdownTab = "project" | "agent" | "model";

const INITIAL_ROWS = 6;
const ACTIVITY_DAYS = 14;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const KNOWN_PROVIDERS = new Set<string>(AgentId.options);

/** Compact numeric token count without unit word: 900, 48.2K, 1.3M, 1.2B. */
function compactNumber(n: number): string {
  if (n < 1000) return n.toLocaleString();
  const [value, unit] =
    n < 999_500 ? [n / 1000, "K"] :
    n < 999_500_000 ? [n / 1_000_000, "M"] :
    [n / 1_000_000_000, "B"];
  const shown = value >= 100 ? Math.round(value).toString() : (Math.round(value * 10) / 10).toString();
  return `${shown}${unit}`;
}

/** Share of total as a compact percentage label ("84%", "<1%", "0%"). */
function shareLabel(part: number, total: number): string {
  if (!total || !part) return "0%";
  const pct = (part / total) * 100;
  return pct < 1 ? "<1%" : `${Math.round(pct)}%`;
}

/** Format a YYYY-MM-DD date key as a short label like "Nov 22". */
function shortDayLabel(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  if (!y || !m || !d) return key;
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
}

/** Format an ISO timestamp as a clean calendar date like "Nov 1, 2026". */
function sinceDateLabel(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** Compact single-line breakdown for a breakdown row (full exact figures stay on hover). */
function compactBreakdown(g: UsageGroup): string {
  const cache = g.cacheReadTokens + g.cacheWriteTokens;
  const parts = [
    `${compactNumber(g.inputTokens)} input`,
    `${compactNumber(g.outputTokens)} output`,
    cache ? `${compactNumber(cache)} cached` : "",
    g.runs > 0 ? plural(g.runs, "run") : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

/**
 * Build a contiguous 14-day series ending on today (or the latest recorded day if ahead). The engine groups runs by
 * the day on the editor's own clock, so today is read off that clock too; the days before it are plain calendar steps.
 */
function buildDailySeries(groups: UsageGroup[]) {
  const valid = groups.filter((g): g is UsageGroup & { key: string } => typeof g.key === "string" && DAY_KEY_RE.test(g.key));
  if (!valid.length) return null;
  const byKey = new Map(valid.map(g => [g.key, g]));
  const todayKey = usageDay(new Date());
  const latestKey = valid.map(g => g.key).sort().at(-1)!;
  const endKey = latestKey > todayKey ? latestKey : todayKey;
  const [ey, em, ed] = endKey.split("-").map(Number) as [number, number, number];
  const endUtc = Date.UTC(ey, em - 1, ed);
  const days = Array.from({ length: ACTIVITY_DAYS }, (_, i) => {
    const key = new Date(endUtc - (ACTIVITY_DAYS - 1 - i) * 86_400_000).toISOString().slice(0, 10);
    const hit = byKey.get(key);
    return {
      key,
      label: key === todayKey ? "Today" : shortDayLabel(key),
      totalTokens: hit?.totalTokens ?? 0,
      runs: hit?.runs ?? 0,
    };
  });
  const maxTokens = Math.max(...days.map(d => d.totalTokens), 0);
  const totalTokens = days.reduce((sum, d) => sum + d.totalTokens, 0);
  const totalRuns = days.reduce((sum, d) => sum + d.runs, 0);
  return { days, maxTokens, totalTokens, totalRuns };
}

/** Live remaining limits for signed-in subscription plans (omitted for API keys and local models). */
function SubscriptionLimits() {
  const hosts = useHostsStore(s => s.hosts);
  const customOpenaiModels = useHostsStore(s => s.customOpenaiModels);
  const customClaudeModels = useHostsStore(s => s.customClaudeModels);
  const customGeminiModels = useHostsStore(s => s.customGeminiModels);
  const refreshingQuota = useHostsStore(s => s.refreshingQuota);
  const refreshQuota = useHostsStore(s => s.refreshQuota);

  const subscriptionAgents = useMemo(
    () => onlineAgents(hosts, customOpenaiModels, customClaudeModels, customGeminiModels).filter(isSubscriptionProvider),
    [hosts, customOpenaiModels, customClaudeModels, customGeminiModels],
  );
  const quotaProviders = useMemo(
    () => subscriptionAgents.filter((a): a is QuotaAgent => Boolean(a.quota)),
    [subscriptionAgents],
  );

  // Quietly refresh stale subscription quota when opening Settings → Usage: once for each plan while it is open. The
  // list is built again whenever the host says it is there, and a plan that reports no limits never stops being stale,
  // so asking on every change kept the checks running and Refresh flipping to "Refreshing…".
  const asked = useRef(new Set<string>());
  useEffect(() => {
    const now = Date.now();
    const stale = subscriptionAgents.some(a => !asked.current.has(a.id) && isQuotaStale(a.quota, now));
    if (!stale) return;
    // One check reads every plan's limits.
    for (const a of subscriptionAgents) asked.current.add(a.id);
    void refreshQuota({ force: false });
  }, [subscriptionAgents, refreshQuota]);

  if (!quotaProviders.length) return null;

  const latestFetchedAt = quotaProviders
    .map(a => a.quota.fetchedAt)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];

  return (
    <section className="card usage-card" aria-label="Subscription limits">
      <div className="usage-band">
        <div className="usage-head">
          <div className="usage-head-title">
            <h3>Plan limits</h3>
            {latestFetchedAt && <span className="usage-head-meta">Updated {formatRelativeAge(latestFetchedAt)}</span>}
          </div>
          <button
            type="button"
            className="btn-quiet usage-refresh"
            disabled={refreshingQuota}
            onClick={() => void refreshQuota({ force: true })}
          >
            <span className={refreshingQuota ? "inline-flex animate-spin" : "inline-flex"}>
              <Icon name="refresh" size={13} />
            </span>
            <span>{refreshingQuota ? "Refreshing…" : "Refresh"}</span>
          </button>
        </div>

        <div className="usage-quota-grid">
          {quotaProviders.map(agent => {
            const minPct = minRemainingPercent(agent.quota, { agentId: agent.id });
            const isLow = minPct !== undefined && minPct < LOW_QUOTA_THRESHOLD;
            const planBadge = agent.quota.plan ?? agent.plan;
            return (
              <div key={agent.id} className="usage-quota-tile" data-low={isLow ? "true" : "false"}>
                <div className="usage-quota-tile-head">
                  <div className="usage-quota-provider">
                    <ProviderIcon id={agent.id} size={15} />
                    <span className="truncate text-[13px] font-medium text-fg">{providerShortName(agent.id)}</span>
                    {planBadge && <span className="usage-pill">{planBadge}</span>}
                  </div>
                  {isLow && <span className="text-[11px] font-medium text-warn">Low</span>}
                </div>

                {agent.quota.buckets.length > 0 ? (
                  <div className="usage-quota-buckets">
                    {agent.quota.buckets.map(bucket => {
                      const bucketLow = bucket.remainingPercent < LOW_QUOTA_THRESHOLD;
                      const countdown = formatResetCountdown(bucket.resetsAt);
                      return (
                        <div key={bucket.id}>
                          <div className="usage-quota-bucket-row">
                            <span className="truncate text-muted">{bucket.label}</span>
                            <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
                              <span className={`font-medium ${bucketLow ? "text-warn" : "text-fg"}`}>
                                {formatPercent(bucket.remainingPercent)}
                              </span>
                              {countdown && (
                                <span className="text-dim" title={`Resets in ${countdown}`}>
                                  · {countdown}
                                </span>
                              )}
                            </span>
                          </div>
                          <div className="usage-meter" aria-hidden="true">
                            <div
                              className={`usage-meter-fill ${bucketLow ? "is-warn" : ""}`}
                              style={{ width: `${Math.max(2, Math.min(100, bucket.remainingPercent))}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : agent.quota.unlimited ? (
                  <p className="mt-2.5 text-[12px] text-muted">Unlimited credits</p>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export function UsageSettings() {
  const { usage, computers, scope, selected, setFilter, loading, refresh, deviceError } = useComputerUsage();
  const [tab, setTab] = useState<BreakdownTab>("project");
  const [expanded, setExpanded] = useState<Partial<Record<BreakdownTab, boolean>>>({});
  const [hoveredDay, setHoveredDay] = useState<string | null>(null);

  const hosts = useHostsStore(s => s.hosts);

  // Map model IDs to friendly display labels and owning providers from known hosts.
  const modelCatalog = useMemo(() => {
    const labels = new Map<string, string>();
    const owners = new Map<string, AgentId>();
    for (const h of hosts) {
      for (const a of h.agents) {
        for (const [id, label] of Object.entries(a.modelLabels ?? {})) {
          if (id && label && !labels.has(id)) labels.set(id, label);
        }
        for (const id of a.models ?? []) {
          if (id && !owners.has(id)) owners.set(id, a.id);
        }
      }
    }
    return { labels, owners };
  }, [hosts]);

  const incomplete = scope.some(c => c.status !== "online" || (c.read && "error" in c.read)) || !!deviceError;
  const total = loading && !usage?.total.runs ? undefined : usage?.total;
  const heroLabel = total ? tokenLabel(total.totalTokens) : "";
  const [heroCount, heroUnit] = heroLabel ? heroLabel.split(" ") : ["—", ""];
  const since = total ? sinceDateLabel(total.firstAt) : "";

  const mixSegments = useMemo(() => {
    if (!total || !total.totalTokens) return [];
    const items = [
      { id: "input", label: "Input", value: total.inputTokens, alwaysShow: true, tone: "is-input" },
      { id: "output", label: "Output", value: total.outputTokens, alwaysShow: true, tone: "is-output" },
      { id: "cacheWrite", label: "Cache write", value: total.cacheWriteTokens, alwaysShow: false, tone: "is-cache-write" },
      { id: "cacheRead", label: "Cache read", value: total.cacheReadTokens, alwaysShow: false, tone: "is-cache-read" },
    ];
    return items.filter(item => item.alwaysShow || item.value > 0);
  }, [total]);

  const daily = useMemo(
    () => (usage?.byDay && total?.totalTokens ? buildDailySeries(usage.byDay) : null),
    [usage?.byDay, total?.totalTokens],
  );
  const activeDay = daily && hoveredDay ? daily.days.find(d => d.key === hoveredDay) ?? null : null;

  const tabs: { id: BreakdownTab; label: string; title: string; empty: string; groups: UsageGroup[] }[] = usage
    ? [
        { id: "project", label: "Projects", title: "By project", empty: "No projects have used tokens yet.", groups: usage.byProject },
        { id: "agent", label: "Providers", title: "By provider", empty: "No providers have used tokens yet.", groups: usage.byAgent },
        { id: "model", label: "Models", title: "By model", empty: "No models have used tokens yet.", groups: usage.byModel },
      ]
    : [];

  const activeTab = tabs.find(t => t.id === tab) ?? tabs[0];
  const sortedRows = useMemo(() => {
    if (!activeTab) return [];
    return [...activeTab.groups].sort((a, b) =>
      b.totalTokens - a.totalTokens || (Date.parse(b.lastAt ?? "") || 0) - (Date.parse(a.lastAt ?? "") || 0),
    );
  }, [activeTab]);

  const isExpanded = Boolean(expanded[tab]);
  const visibleRows = isExpanded ? sortedRows : sortedRows.slice(0, INITIAL_ROWS);
  const hiddenCount = Math.max(0, sortedRows.length - visibleRows.length);
  const grandTotal = total?.totalTokens || sortedRows.reduce((sum, g) => sum + g.totalTokens, 0);

  const hasBreakdown = Boolean(
    usage && (
      (total?.runs ?? 0) > 0 ||
      usage.byProject.length > 0 ||
      usage.byAgent.length > 0 ||
      usage.byModel.length > 0
    ),
  );

  return (
    <div className="usage-stack">
      <SubscriptionLimits />

      <section className="card usage-card" aria-label="Token usage">
        <div className="usage-band">
          <div className="usage-head">
            <div className="flex min-w-0 items-center gap-3">
              <h3>Tokens</h3>
              {computers.length > 1 && <PreferenceSelect compact label="Filter usage by computer" value={selected}
                options={[
                  { value: "all", label: "All computers" },
                  ...computers.map(({ id, device, status }) => ({
                    ...computerChoice(id, device, { connected: !!id && status === "online" }),
                    tag: !id ? "This computer" : status === "offline" ? "Offline" : status === "reconnecting" ? "Reconnecting…" : undefined,
                  })),
                ]}
                onChange={id => { setFilter(id); setExpanded({}); setHoveredDay(null); }} />}
            </div>
            <button type="button" className="btn-quiet usage-refresh" disabled={loading} onClick={refresh}>
              <span className={loading ? "inline-flex animate-spin" : "inline-flex"}>
                <Icon name="refresh" size={13} />
              </span>
              <span>{loading ? "Loading…" : "Refresh"}</span>
            </button>
          </div>

          <div className={`usage-hero ${daily ? "has-chart" : ""}`}>
            <div className="usage-hero-main">
              <div className="usage-figure" title={total ? `${total.totalTokens.toLocaleString()} tokens` : undefined}>
                <span>{heroCount}</span>
                {heroUnit && <span className="usage-figure-unit"> {heroUnit}</span>}
              </div>

              {total ? (
                <p className="usage-meta">
                  {total.runs
                    ? `${total.runs === 1 ? "1 run" : `${total.runs.toLocaleString()} runs`}${since ? ` since ${since}` : ""}`
                    : incomplete ? "No usage on the available computers." : "No runs have reported tokens yet."}
                </p>
              ) : loading ? (
                <p className="usage-meta">Reading token history…</p>
              ) : null}

              {mixSegments.length > 0 && total && (
                <div className="usage-mix">
                  <div className="usage-mix-bar" aria-hidden="true">
                    {mixSegments
                      .filter(seg => seg.value > 0)
                      .map(seg => (
                        <span
                          key={seg.id}
                          className={`usage-mix-seg ${seg.tone}`}
                          style={{ flexGrow: seg.value }}
                          title={`${seg.label}: ${seg.value.toLocaleString()} tokens (${shareLabel(seg.value, total.totalTokens)})`}
                        />
                      ))}
                  </div>
                  <div className="usage-mix-legend">
                    {mixSegments.map(seg => {
                      const extra = seg.id === "output" && total.reasoningTokens > 0
                        ? ` (${total.reasoningTokens.toLocaleString()} reasoning)`
                        : "";
                      return (
                        <span
                          key={seg.id}
                          className="usage-legend-item"
                          title={`${seg.label}: ${seg.value.toLocaleString()} tokens${extra}`}
                        >
                          <span className={`usage-legend-dot ${seg.tone}`} aria-hidden="true" />
                          <span className="text-muted">{seg.label}</span>
                          <span className="font-medium text-fg tabular-nums">{compactNumber(seg.value)}</span>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {daily && (
              <div className="usage-activity" aria-label="Daily token activity">
                <div className="usage-activity-head">
                  <span className={`whitespace-nowrap ${activeDay ? "font-medium text-fg" : "text-muted"}`}>
                    {activeDay ? activeDay.label : "Last 14 days"}
                  </span>
                  <span className="tabular-nums text-dim text-right">
                    {activeDay
                      ? activeDay.totalTokens
                        ? <DotList className="justify-end" items={[tokenLabel(activeDay.totalTokens), plural(activeDay.runs, "run")]} />
                        : "No activity"
                      : daily.totalRuns
                        ? <DotList className="justify-end" items={[tokenLabel(daily.totalTokens), plural(daily.totalRuns, "run")]} />
                        : "No recent activity"}
                  </span>
                </div>

                <div className="usage-bars" onMouseLeave={() => setHoveredDay(null)}>
                  {daily.days.map(day => {
                    const heightPct = day.totalTokens && daily.maxTokens
                      ? Math.max(8, Math.round((day.totalTokens / daily.maxTokens) * 100))
                      : 0;
                    const active = hoveredDay === day.key;
                    return (
                      <button
                        key={day.key}
                        type="button"
                        className="usage-bar-col"
                        data-active={active || undefined}
                        aria-label={`${day.label}: ${day.totalTokens ? `${tokenLabel(day.totalTokens)}, ${plural(day.runs, "run")}` : "No activity"}`}
                        onMouseEnter={() => setHoveredDay(day.key)}
                        onFocus={() => setHoveredDay(day.key)}
                        onBlur={() => setHoveredDay(curr => (curr === day.key ? null : curr))}
                      >
                        <span
                          className={`usage-bar-fill ${day.totalTokens ? "" : "is-empty"}`}
                          style={heightPct ? { height: `${heightPct}%` } : undefined}
                        />
                      </button>
                    );
                  })}
                </div>

                <div className="usage-activity-axis" aria-hidden="true">
                  <span>{daily.days[0]?.label}</span>
                  <span>{daily.days.at(-1)?.label}</span>
                </div>
              </div>
            )}
          </div>

          {scope.map(({ id, device, status, read }) => {
            if (status === "online" && read && !("error" in read)) return null;
            if (status === "online" && !read && !total) return null;
            return <div key={id} className="mt-2 text-[12px] text-muted" role="status">
              {status === "offline" ? <>
                {device.name} is offline. Its usage is unavailable.{" "}
                <ReconnectButton device={id} name={device.name} />
              </> : status === "reconnecting" ? `Reconnecting to ${device.name}…`
                : read && "error" in read ? <InlineError>Couldn’t read usage from {device.name}. {read.error}</InlineError>
                : `Reading usage from ${device.name}…`}
            </div>;
          })}
          {deviceError && <div className="mt-2"><InlineError>Couldn’t check linked computers. {deviceError}</InlineError></div>}
          {usage?.mixed && <p className="mt-2 text-[12px] text-muted">Update Scarlet on all computers to avoid counting moved projects twice.</p>}
          {usage?.byDay === null && <p className="mt-2 text-[12px] text-muted">Daily activity is unavailable.</p>}
        </div>

        {hasBreakdown && usage && activeTab && (
          <div className="usage-band">
            <div className="usage-breakdown-head">
              <div className="control-tabs" role="tablist" aria-label="Token breakdown">
                {tabs.map((t, idx) => {
                  const selected = t.id === activeTab.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => setTab(t.id)}
                      onKeyDown={e => {
                        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                        e.preventDefault();
                        const next = tabs[(idx + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
                        setTab(next.id);
                        (e.currentTarget.parentElement?.children[(idx + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length] as HTMLElement | undefined)?.focus();
                      }}
                      className={`usage-tab ${selected ? "is-active" : ""}`}
                    >
                      <span>{t.label}</span>
                      {t.groups.length > 0 && <span className="usage-tab-count">{t.groups.length}</span>}
                    </button>
                  );
                })}
              </div>
            </div>

            <div role="tabpanel" aria-label={activeTab.title} className="usage-list">
              {!sortedRows.length ? (
                <p className="usage-empty">{activeTab.empty}</p>
              ) : (
                <>
                  {visibleRows.map(g => {
                    const share = grandTotal > 0 ? g.totalTokens / grandTotal : 0;
                    const barPct = share > 0 ? Math.max(1.5, Math.min(100, share * 100)) : 0;
                    const lastUsed = relTime(g.lastAt ?? undefined);

                    let primary = "";
                    let secondaryCode = "";
                    let tag = "";
                    let computer: string | undefined;
                    let mutedTitle = false;
                    let providerIconId: AgentId | null = null;

                    if (activeTab.id === "project") {
                      const meta = g.key ? usage.projects.get(g.key) : undefined;
                      primary = meta?.name || "Deleted project";
                      computer = meta?.computer;
                      mutedTitle = !meta;
                      if (meta?.trashed) tag = "Trash";
                    } else if (activeTab.id === "agent") {
                      primary = (g.key && AGENT_LABEL[g.key as AgentId]) || g.key || "Unknown provider";
                      if (g.key && KNOWN_PROVIDERS.has(g.key)) providerIconId = g.key as AgentId;
                    } else {
                      if (!g.key) {
                        primary = "Default model";
                      } else {
                        const friendly = modelCatalog.labels.get(g.key) ?? modelIdLabel(g.key);
                        primary = friendly;
                        if (friendly !== g.key) secondaryCode = g.key;
                        // A model a live host serves through Ollama, LM Studio, OpenRouter or a custom endpoint is that provider's, whatever
                        // its name suggests (Ollama's gpt-oss is not Codex's).
                        const owner = modelCatalog.owners.get(g.key);
                        providerIconId = (owner && isExtraProvider(owner) ? owner : providerOfModel(g.key) ?? owner) ?? null;
                      }
                    }

                    return (
                      <div key={g.key ?? ""} className="usage-row">
                        <div className="usage-row-top">
                          {activeTab.id !== "project" && (
                            <span className="usage-row-icon" aria-hidden="true">
                              {providerIconId ? <ProviderIcon id={providerIconId} size={14} /> : <Icon name="stack" size={13} />}
                            </span>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="usage-row-title">
                              <span className={`truncate font-medium ${mutedTitle ? "text-muted" : "text-fg"}`}>{primary}</span>
                              {computer && <span className="max-w-[48%] truncate text-[12px] text-dim" title={computer}>{computer}</span>}
                              {tag && <span className="usage-pill">{tag}</span>}
                              {secondaryCode && <span className="usage-row-code">{secondaryCode}</span>}
                            </div>
                            <div className="usage-row-sub" title={tokenBreakdown(g)}>
                              {compactBreakdown(g)}
                            </div>
                          </div>
                          <div className="usage-row-right">
                            <div className="text-[13px] font-medium text-fg tabular-nums" title={`${g.totalTokens.toLocaleString()} tokens`}>
                              {tokenLabel(g.totalTokens)}
                            </div>
                            <div className="text-[11px] text-dim tabular-nums">
                              {shareLabel(g.totalTokens, grandTotal)}
                              {lastUsed ? ` · ${lastUsed}` : ""}
                            </div>
                          </div>
                        </div>
                        <div className="usage-row-bar" aria-hidden="true">
                          <span className="usage-row-bar-fill" style={{ width: `${barPct}%` }} />
                        </div>
                      </div>
                    );
                  })}

                  {(hiddenCount > 0 || isExpanded) && sortedRows.length > INITIAL_ROWS && (
                    <button
                      type="button"
                      className="usage-expand-btn"
                      onClick={() => setExpanded(prev => ({ ...prev, [tab]: !prev[tab] }))}
                    >
                      {isExpanded ? "Show fewer" : `Show all ${sortedRows.length}`}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
