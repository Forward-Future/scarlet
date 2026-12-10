import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { isProjectEditTask } from "@scarlet/shared";
import { Icon } from "../../components/ui/primitives";
import { formatEstimatedCost, plural, tokenLabel } from "../../lib/format";
import { projectUsage, projectUsageTotals } from "../../lib/projectUsage";
import { isWorkingTask, workTimeLabel } from "../../lib/taskRun";
import { usePopoverDismiss } from "../../lib/uiHooks";
import { useProjectStore } from "../../stores/project";

export function ProjectUsageButton() {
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
  const tip = status === "error" ? "Project usage · History unavailable"
    : !status && total.totalTokens ? `Project usage · ${tokenLabel(total.totalTokens)} · ${cost}` : "Project usage";

  return <div ref={control} className="flex shrink-0">
    <button type="button" ref={trigger} className="btn-icon aria-expanded:bg-raised aria-expanded:text-fg"
      aria-label="Project usage" title={tip} aria-haspopup="dialog" aria-expanded={open}
      aria-controls={open ? id : undefined} onClick={() => setOpen(shown => !shown)}>
      <Icon name="usage" size={16} />
    </button>
    {open && <ProjectUsagePanel id={id} />}
  </div>;
}

/** Only the open panel follows the clock and builds the request list. */
function ProjectUsagePanel({ id }: { id: string }) {
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const target = list.current && list.current.scrollHeight > list.current.clientHeight ? list.current : panel.current;
    target?.focus({ preventScroll: true });
  }, []);
  const data = useProjectStore(useShallow(({ current }) => current && ({
    tasks: current.tasks, handOffs: current.handOffs, taskUsage: current.taskUsage, taskEvents: current.taskEvents,
    status: current.taskUsageStatus,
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
  return <div id={id} ref={panel} className="project-usage" role="dialog" aria-label="Project usage"
    tabIndex={-1} data-escape-owner data-log-private>
    <div className="project-usage-title">
      <h2>Project usage</h2>
      {!!usage?.requests.length && <span>{plural(usage.requests.length, "request")}</span>}
    </div>
    {incomplete && <p className="mt-3">Couldn’t load usage history.{usage?.totalTokens ? " These figures may be incomplete." : ""}</p>}
    {!usage?.totalTokens ? !incomplete && <p className="mt-3">{usage ? "No tokens reported yet." : "Loading usage…"}</p> : <>
      <dl>
        <div><dt>{incomplete ? "Reported tokens" : "Total tokens"}</dt><dd>{usage.totalTokens.toLocaleString()}</dd></div>
        <div><dt>Active time</dt><dd>{usage.activeMs == null ? "—" : workTimeLabel(usage.activeMs, !!running)}</dd></div>
        <div><dt>Estimated cost</dt><dd>{formatEstimatedCost(usage.estimatedApiCostUsd)}</dd></div>
      </dl>
      <div className="project-usage-requests" ref={list} tabIndex={0} role="region" aria-label="Request history">
        <table aria-label="Usage by request">
          <thead><tr><th>Request</th><th>Tokens</th><th>Est. cost</th></tr></thead>
          <tbody>
            {usage.requests.map(row => <tr key={row.id}>
              <th scope="row" title={row.label}>{row.label || "Untitled request"}</th>
              <td>{row.totalTokens.toLocaleString()}</td><td>{formatEstimatedCost(row.estimatedApiCostUsd)}</td>
            </tr>)}
            {usage.other && <tr>
              <th scope="row">Other usage</th>
              <td>{usage.other.totalTokens.toLocaleString()}</td><td>{formatEstimatedCost(usage.other.estimatedApiCostUsd)}</td>
            </tr>}
          </tbody>
        </table>
        <p className="project-usage-note">{usage.estimatedApiCostUsd == null
          ? "Some reported tokens have no price, so the total cost is unavailable."
          : "Estimated at standard API rates. Your bill may differ."}</p>
      </div>
    </>}
  </div>;
}
