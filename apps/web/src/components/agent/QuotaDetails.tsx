import { Icon, Spinner } from "../ui/primitives";
import { ProviderIcon } from "./ModelProviders";
import {
  LOW_QUOTA_THRESHOLD, formatPercent, formatRelativeAge, formatResetCountdown, minRemainingPercent, providerShortName, type QuotaAgent,
} from "./subscriptionQuota";

/**
 * The collapsed subscription quota button shared by every model selector's dock. Called as a function alongside
 * `QuotaDetails` so the dock reconciles cleanly across expand/collapse.
 */
export function QuotaSummaryButton({ pillText, low, title, onOpen }: {
  pillText: string;
  low: boolean;
  title: string;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={false}
      aria-label="Subscription quota"
      aria-description={title}
      data-low={low ? "true" : "false"}
      title={title}
      onClick={onOpen}
      className={`inline-flex h-[38px] shrink-0 items-center gap-2 whitespace-nowrap px-3.5 text-[12.5px] tabular-nums transition-colors hover:bg-raised/60 ${
        low ? "text-warn" : "text-muted hover:text-fg"
      }`}
    >
      {pillText}
      <Icon name="down" size={12} />
    </button>
  );
}

/** Keep the last readings in view during a refresh, with one section per subscription. */
export function QuotaDetails({ quotaProviders, refreshingQuota, onRefresh, onDone }: {
  quotaProviders: QuotaAgent[];
  refreshingQuota: boolean;
  onRefresh: () => void;
  onDone: () => void;
}) {
  const latestQuotaFetchedAt = quotaProviders
    .map((a) => a.quota.fetchedAt)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  const age = formatRelativeAge(latestQuotaFetchedAt);
  return (
    <div aria-label="Subscription quota details">
      <div className="flex h-[38px] items-center justify-between gap-1.5 pl-3.5 pr-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[12.5px] font-medium text-fg">Quota</span>
          <span role="status" className="truncate text-[11.5px] text-dim">
            {refreshingQuota ? "Refreshing…" : age === "just now" ? "Just now" : age && `Updated ${age}`}
          </span>
        </div>
        <div className="flex shrink-0 items-center">
          <button
            type="button"
            aria-label="Refresh subscription quota"
            title="Refresh subscription quota"
            disabled={refreshingQuota}
            onClick={onRefresh}
            className="flex size-6 items-center justify-center rounded text-muted transition-colors hover:bg-raised hover:text-fg"
          >
            {refreshingQuota ? <Spinner className="size-3" /> : <Icon name="refresh" size={14} />}
          </button>
          <button
            type="button"
            aria-expanded={true}
            onClick={onDone}
            className="inline-flex h-6 items-center gap-2 rounded px-1 text-[12px] font-medium text-fg transition-colors hover:bg-raised/60"
          >
            Done
            <span className="inline-flex rotate-180 text-muted">
              <Icon name="down" size={12} />
            </span>
          </button>
        </div>
      </div>
      <div className="max-h-[min(42vh,22rem)] divide-y divide-line/70 overflow-y-auto overscroll-contain">
        {quotaProviders.map((agent) => {
          const minPct = minRemainingPercent(agent.quota, { agentId: agent.id });
          const isLow = minPct !== undefined && minPct < LOW_QUOTA_THRESHOLD;
          const plan = agent.quota.plan ?? agent.plan;
          const unlimited = agent.quota.unlimited && !agent.quota.buckets.length;
          return (
            <div
              key={agent.id}
              data-quota-card={agent.id}
              data-low={isLow ? "true" : "false"}
              className="px-3.5 py-3.5 first:pt-1.5"
            >
              <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] leading-[18px] last:mb-0">
                <ProviderIcon id={agent.id} size={14} />
                <span className="shrink-0 text-[12.5px] font-medium text-fg">{providerShortName(agent.id)}</span>
                {plan && <span className="ml-1 truncate text-dim" title={plan}>{plan}</span>}
                {unlimited && <span className="ml-auto shrink-0 text-muted">Unlimited</span>}
              </div>
              {agent.quota.buckets.map((bucket) => {
                const low = bucket.remainingPercent < LOW_QUOTA_THRESHOLD;
                const countdown = formatResetCountdown(bucket.resetsAt);
                const reset = countdown === "soon" ? "soon" : countdown && `in ${countdown}`;
                return (
                  <div key={bucket.id} className="mb-3 last:mb-0">
                    <div className="grid grid-cols-[minmax(0,1fr)_auto_5rem] items-center gap-2 text-[11.5px] leading-4 tabular-nums">
                      <span className="truncate text-muted" title={bucket.label}>
                        {["5-hour", "5h", "5-hour limit"].includes(bucket.label) ? "5 hours" : bucket.label}
                      </span>
                      <span className={`font-medium ${low ? "text-warn" : "text-fg/85"}`}>
                        {low && <span className="sr-only">Low quota, </span>}
                        {formatPercent(bucket.remainingPercent)}
                      </span>
                      {reset && (
                        <span className="text-right text-dim" title={`Resets ${reset}`}>
                          <span className="sr-only">Resets </span>{reset}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 h-[3px] overflow-hidden rounded-full bg-line" aria-hidden="true">
                      <div
                        className={`h-full rounded-full transition-[width] duration-150 ${low ? "bg-warn" : "bg-fg/85"}`}
                        style={{ width: `${bucket.remainingPercent}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
