import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { isProjectEditTask } from "@scarlet/shared";
import { versionDisplayName } from "../../components/shell/VersionSwitcher";
import { Icon } from "../../components/ui/primitives";
import { cacheHitDescription, formatCacheHitRate, formatEstimatedCost, plural, tokenBreakdown, tokenLabel } from "../../lib/format";
import { projectUsage, projectUsageTotals, type RequestUsage } from "../../lib/projectUsage";
import { isWorkingTask, workTimeLabel } from "../../lib/taskRun";
import { usePopoverDismiss } from "../../lib/uiHooks";
import { useProjectStore } from "../../stores/project";

type OpenRequest = (requestId: string, branch: string) => boolean | void;

const OTHER_HINT = "Background checks and helpers outside your chat requests.";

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
  const list = useRef<HTMLDivElement>(null);
  const [otherOpen, setOtherOpen] = useState(true);
  useLayoutEffect(() => {
    const target = list.current && list.current.scrollHeight > list.current.clientHeight ? list.current : panel.current;
    target?.focus({ preventScroll: true });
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
  const activeBranch = data?.activeBranch ?? "main";
  const canOpen = (row: RequestUsage) => !!onOpenRequest && (
    row.branch === activeBranch || row.branch === "main" || !data?.branches || data.branches.some(b => b.name === row.branch)
  );
  return <div id={id} ref={panel} className="project-usage" role="dialog" aria-label="Project usage"
    tabIndex={-1} data-escape-owner data-log-private>
    <div className="project-usage-title">
      <h2>Project usage</h2>
      {!!usage?.requests.length && <span>{plural(usage.requests.length, "request")}</span>}
    </div>
    {incomplete && <p className="mt-3">Couldn’t load usage history.{usage?.totalTokens ? " These figures may be incomplete." : ""}</p>}
    {!usage?.totalTokens ? !incomplete && <p className="mt-3">{usage ? "No tokens reported yet." : "Loading usage…"}</p> : <>
      <dl>
        <div>
          <dt>{incomplete ? "Reported tokens" : "Total tokens"}</dt>
          <dd title={tokenBreakdown(usage)}>{usage.totalTokens.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Active time</dt>
          <dd>{usage.activeMs == null ? "—" : workTimeLabel(usage.activeMs, !!running)}</dd>
        </div>
        <div>
          <dt>Cache hit rate</dt>
          <dd title={cacheHitDescription(usage)}>{formatCacheHitRate(usage)}</dd>
        </div>
        <div>
          <dt>Estimated cost</dt>
          <dd>{formatEstimatedCost(usage.estimatedApiCostUsd)}</dd>
        </div>
      </dl>
      <div className="project-usage-requests" ref={list} tabIndex={0} role="region" aria-label="Request history">
        <table aria-label="Usage by request">
          <thead><tr><th>Request</th><th>Tokens</th><th>Cache</th><th>Est. cost</th></tr></thead>
          <tbody>
            {usage.requests.map(row => {
              const label = row.label || "Untitled request";
              const title = row.branch !== activeBranch ? `${label} · ${versionDisplayName(row.branch)}` : label;
              return <tr key={row.id}>
                <th scope="row">
                  {canOpen(row)
                    ? <button type="button" className="project-usage-link" title={title}
                        onClick={() => { if (onOpenRequest!(row.id, row.branch) !== false) onClose(); }}>
                        {label}
                      </button>
                    : <span title={title}>{label}</span>}
                </th>
                <td title={tokenBreakdown(row)}>{row.totalTokens.toLocaleString()}</td>
                <td title={cacheHitDescription(row)}>{formatCacheHitRate(row)}</td>
                <td>{formatEstimatedCost(row.estimatedApiCostUsd)}</td>
              </tr>;
            })}
            {usage.other && <>
              <tr className="project-usage-other">
                <th scope="row">
                  {usage.other.items.length > 0
                    ? <button type="button" className="project-usage-toggle" aria-expanded={otherOpen}
                        title={OTHER_HINT} onClick={() => setOtherOpen(shown => !shown)}>
                        <Icon name="chevron" size={11} />
                        <span>Other usage</span>
                      </button>
                    : <span title={OTHER_HINT}>Other usage</span>}
                </th>
                <td title={tokenBreakdown(usage.other)}>{usage.other.totalTokens.toLocaleString()}</td>
                <td title={cacheHitDescription(usage.other)}>{formatCacheHitRate(usage.other)}</td>
                <td>{formatEstimatedCost(usage.other.estimatedApiCostUsd)}</td>
              </tr>
              {otherOpen && usage.other.items.map(item => <tr key={item.key} className="project-usage-sub">
                <th scope="row" title={`${item.label} — ${item.description}${item.runs > 1 ? ` (${plural(item.runs, "run")})` : ""}`}>
                  <span className="project-usage-sub-label">
                    <span>{item.label}</span>
                    {item.runs > 1 && <span className="project-usage-count" aria-label={plural(item.runs, "run")}>{item.runs}</span>}
                  </span>
                </th>
                <td title={tokenBreakdown({ ...item, runs: item.runs })}>{item.totalTokens.toLocaleString()}</td>
                <td title={cacheHitDescription(item)}>{formatCacheHitRate(item)}</td>
                <td>{formatEstimatedCost(item.estimatedApiCostUsd)}</td>
              </tr>)}
            </>}
          </tbody>
        </table>
        <p className="project-usage-note">{usage.estimatedApiCostUsd == null
          ? "Some reported tokens have no price, so the total cost is unavailable."
          : "Estimated at standard API rates. Your bill may differ."}</p>
      </div>
    </>}
  </div>;
}
