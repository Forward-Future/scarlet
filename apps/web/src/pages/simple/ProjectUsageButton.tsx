import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { isProjectEditTask } from "@scarlet/shared";
import { versionDisplayName } from "../../components/shell/VersionSwitcher";
import { Icon } from "../../components/ui/primitives";
import { cacheHitDescription, formatCacheHitRate, formatEstimatedCost, plural, tokenBreakdown, tokenCount, tokenLabel } from "../../lib/format";
import { projectUsage, projectUsageTotals, type RequestUsage, type UsageSummary } from "../../lib/projectUsage";
import { isWorkingTask, workTimeLabel } from "../../lib/taskRun";
import { usePopoverDismiss } from "../../lib/uiHooks";
import { useProjectStore } from "../../stores/project";

type OpenRequest = (requestId: string, branch: string) => boolean | void;

const PREVIEW_REQUESTS = 5;
const OTHER_HINT = "Background checks and helpers outside your chat requests.";
const UNPRICED_HINT = "Some reported tokens have no listed price, so total cost is unavailable.";
const RATES_HINT = "Estimated at standard API rates. Your bill may differ.";

function metricsHint(usage: UsageSummary & { runs?: number }) {
  const cache = formatCacheHitRate(usage);
  const cost = usage.estimatedApiCostUsd != null ? `${formatEstimatedCost(usage.estimatedApiCostUsd)} est.` : "no price listed";
  return [
    `${usage.totalTokens.toLocaleString()} tokens`,
    cache !== "—" ? `${cache} cached` : "",
    cost,
    tokenBreakdown(usage),
  ].filter(Boolean).join(" · ");
}

export function ProjectUsageButton({ onOpenRequest }: { onOpenRequest?: OpenRequest } = {}) {
  const [open, setOpen] = useState(false);
  const control = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  usePopoverDismiss(open, control, trigger, () => setOpen(false));

  const reports = useProjectStore(s => s.current?.taskUsage);
  const helpers = useProjectStore(s => s.current?.handOffs);
  const status = useProjectStore(s => s.current?.taskUsageStatus);
  const total = useMemo(() => projectUsageTotals(reports, helpers), [reports, helpers]);
  const cost = total.estimatedApiCostUsd == null ? "Cost unavailable" : `${formatEstimatedCost(total.estimatedApiCostUsd)} est.`;
  const tip = status === "error" ? "Project usage\nHistory unavailable"
    : !status && total.totalTokens ? `Project usage\n${tokenLabel(total.totalTokens)}\n${cost}` : "Project usage";

  return <div ref={control} className="flex shrink-0">
    <button type="button" ref={trigger} className="btn-icon aria-expanded:bg-raised aria-expanded:text-fg"
      aria-label="Project usage" title={tip} aria-haspopup="dialog" aria-expanded={open}
      aria-controls={open ? id : undefined} onClick={() => setOpen(shown => !shown)}>
      <Icon name="usage" size={16} />
    </button>
    {open && <ProjectUsagePanel id={id} onClose={() => setOpen(false)} onOpenRequest={onOpenRequest} />}
  </div>;
}

/** Only the open panel follows the clock and builds the request list. */
function ProjectUsagePanel({ id, onClose, onOpenRequest }: { id: string; onClose: () => void; onOpenRequest?: OpenRequest }) {
  const panel = useRef<HTMLDivElement>(null);
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [otherOpen, setOtherOpen] = useState(false);
  useLayoutEffect(() => {
    panel.current?.focus({ preventScroll: true });
  }, []);
  const data = useProjectStore(useShallow(({ current }) => current && ({
    tasks: current.tasks, handOffs: current.handOffs, taskUsage: current.taskUsage, taskEvents: current.taskEvents,
    status: current.taskUsageStatus, branches: current.branches, activeBranch: current.project.branch ?? "main",
  })));
  const running = data?.tasks.some(t => isProjectEditTask(t) && isWorkingTask(t.state));
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => tick(n => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  const usage = data && data.status !== "loading" && data.taskUsage ? projectUsage(data, Date.now()) : undefined;
  const incomplete = data?.status === "error";
  const priced = usage?.estimatedApiCostUsd != null;
  const hasDetails = !!usage && (usage.requests.length > 0 || !!usage.other);
  const cacheRate = usage ? formatCacheHitRate(usage) : "—";
  const hasCache = cacheRate !== "—";
  const activeBranch = data?.activeBranch ?? "main";
  const canOpen = (row: RequestUsage) => !!onOpenRequest && (
    row.branch === activeBranch || row.branch === "main" || !data?.branches || data.branches.some(b => b.name === row.branch)
  );
  const visibleRequests = usage && !showAll ? usage.requests.slice(0, PREVIEW_REQUESTS) : usage?.requests ?? [];
  const panelClass = `project-usage${detailsOpen && hasDetails ? " is-expanded" : ""}${priced ? " is-priced" : ""}`;

  return <div id={id} ref={panel} className={panelClass} role="dialog" aria-label="Project usage"
    tabIndex={-1} data-escape-owner data-log-private>
    <div className="project-usage-title">
      <h2>Project usage</h2>
    </div>
    {incomplete && <p className="mt-3">Couldn’t load usage history.{usage?.totalTokens ? " These figures may be incomplete." : ""}</p>}
    {!usage?.totalTokens ? !incomplete && <p className="mt-3">{usage ? "No tokens reported yet." : "Loading usage…"}</p> : <>
      <dl className={priced ? "is-three" : undefined}>
        {priced && <div title={RATES_HINT}>
          <dt>est. cost</dt>
          <dd>{formatEstimatedCost(usage.estimatedApiCostUsd)}</dd>
        </div>}
        <div title={`${usage.totalTokens.toLocaleString()} tokens · ${tokenBreakdown(usage)}`}>
          <dt>{incomplete ? "reported tokens" : "tokens"}</dt>
          <dd>{tokenCount(usage.totalTokens)}</dd>
        </div>
        <div>
          <dt>active time</dt>
          <dd>{usage.activeMs == null ? "—" : workTimeLabel(usage.activeMs, !!running)}</dd>
        </div>
      </dl>
      {(hasCache || !priced) && <p className="project-usage-meta">
        {hasCache && <span title={cacheHitDescription(usage)}>{cacheRate} cached</span>}
        {hasCache && !priced && <span aria-hidden="true"> · </span>}
        {!priced && <span title={UNPRICED_HINT}>cost unavailable</span>}
      </p>}
      {hasDetails && <>
        {detailsOpen && <div id={detailsId} className="project-usage-requests" tabIndex={0} role="region" aria-label="Request history">
          {visibleRequests.length > 0 && <>
            <table aria-label="Usage by request">
              <tbody>
                {visibleRequests.map(row => {
                  const label = row.label || "Untitled request";
                  const linkTitle = row.branch !== activeBranch ? `${label} · ${versionDisplayName(row.branch)}` : label;
                  const hint = metricsHint(row);
                  return <tr key={row.id}>
                    <th scope="row">
                      {canOpen(row)
                        ? <button type="button" className="project-usage-link" title={linkTitle}
                            onClick={() => { if (onOpenRequest!(row.id, row.branch) !== false) onClose(); }}>
                            {label}
                          </button>
                        : <span title={linkTitle}>{label}</span>}
                    </th>
                    <td className={priced ? "is-dim" : undefined} title={hint}>{tokenCount(row.totalTokens)}</td>
                    {priced && <td className="project-usage-cost" title={hint}>{formatEstimatedCost(row.estimatedApiCostUsd)}</td>}
                  </tr>;
                })}
              </tbody>
            </table>
            {usage.requests.length > PREVIEW_REQUESTS && <button type="button" className="project-usage-more"
              onClick={() => setShowAll(all => !all)}>
              {showAll ? "Show fewer" : `Show all ${usage.requests.length}`}
            </button>}
          </>}
          {usage.other && <div className={visibleRequests.length > 0 ? "project-usage-other-wrap" : undefined}>
            <table aria-label="Background usage">
              <tbody>
                <tr className="project-usage-other">
                  <th scope="row">
                    {usage.other.items.length > 0
                      ? <button type="button" className="project-usage-toggle" aria-expanded={otherOpen}
                          title={OTHER_HINT} onClick={() => setOtherOpen(shown => !shown)}>
                          <Icon name="chevron" size={11} />
                          <span>Background</span>
                        </button>
                      : <span title={OTHER_HINT}>Background</span>}
                  </th>
                  <td title={metricsHint(usage.other)}>{tokenCount(usage.other.totalTokens)}</td>
                  {priced && <td className="project-usage-cost" title={metricsHint(usage.other)}>{formatEstimatedCost(usage.other.estimatedApiCostUsd)}</td>}
                </tr>
                {otherOpen && usage.other.items.map(item => {
                  const hint = metricsHint({ ...item, runs: item.runs });
                  return <tr key={item.key} className="project-usage-sub">
                    <th scope="row" title={`${item.label} — ${item.description}${item.runs > 1 ? ` (${plural(item.runs, "run")})` : ""}`}>
                      <span className="project-usage-sub-label">
                        <span>{item.label}</span>
                        {item.runs > 1 && <span className="project-usage-count" aria-label={plural(item.runs, "run")}>{item.runs}</span>}
                      </span>
                    </th>
                    <td title={hint}>{tokenCount(item.totalTokens)}</td>
                    {priced && <td className="project-usage-cost" title={hint}>{formatEstimatedCost(item.estimatedApiCostUsd)}</td>}
                  </tr>;
                })}
              </tbody>
            </table>
          </div>}
        </div>}
        <div className="project-usage-footer-wrap">
          <button type="button" className="project-usage-footer" aria-expanded={detailsOpen}
            aria-controls={detailsOpen ? detailsId : undefined} onClick={() => setDetailsOpen(shown => !shown)}>
            <span>{detailsOpen ? "Hide details" : "Show details"}</span>
            <Icon name="chevron" size={12} />
          </button>
        </div>
      </>}
    </>}
  </div>;
}
