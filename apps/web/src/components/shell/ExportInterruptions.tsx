import { deviceName } from "../../lib/deviceScope";
import { exportFailureSeen, useExports, type ExportJob } from "../../lib/exportJobs";
import { Icon } from "../ui/primitives";

export function ExportInterruptionMessage({ job, inSheet = false }: { job: ExportJob; inSheet?: boolean }) {
  const computer = job.device && deviceName(job.device);
  const dropped = computer ? `Scarlet lost contact with ${computer}.` : "The connection dropped.";
  const reconnected = computer ? `${computer} reconnects` : "the connection returns";
  return <ExportMessage
    waiting={!job.resume}
    title={job.resume ? "Export interrupted" : "Waiting to reconnect"}
    name={inSheet ? undefined : job.file.name}
    detail={job.resume ? `${dropped} Resume when it’s back?` : `Scarlet will resume automatically when ${reconnected}.`}
  />;
}

function ExportMessage({ title, name, detail, waiting }: { title: string; name?: string; detail: string; waiting?: boolean }) {
  return (
    <div role={waiting ? "status" : "alert"} className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <div className="flex items-center gap-2 font-medium">
        <span className={waiting ? "text-muted" : "text-warn"}><Icon name={waiting ? "clock" : "warning"} /></span>
        <span className="shrink-0">{title}</span>
        {name && <span className="truncate font-normal text-muted" title={name} data-log-private>{name}</span>}
      </div>
      <p className="mt-0.5 text-xs text-muted" data-log-private>{detail}</p>
    </div>
  );
}

export function ExportInterruptionActions({ job, onClose }: { job: ExportJob; onClose?: () => void }) {
  return <>
    <button type="button" className="btn-quiet" onClick={job.cancel}>Cancel export</button>
    {job.resume ? <button type="button" className="btn-primary" onClick={job.resume}>Resume automatically</button>
      : onClose && <button type="button" className="btn-primary" onClick={onClose}>Continue editing</button>}
  </>;
}

/** Closing Export or navigating away from the project leaves the choice in reach. */
export default function ExportInterruptions() {
  const jobs = useExports(s => s.jobs);
  return Object.entries(jobs).map(([id, job]) => {
    if (job?.phase === "failed" && job.recoveryFailed && !job.seen) return (
      <aside key={id} aria-label="Export recovery failed" className="export-interruption-strip">
        <ExportMessage title="Couldn’t resume export" name={job.file.name} detail={job.error} />
        <button type="button" className="btn-quiet" onClick={() => exportFailureSeen(id)}>Dismiss</button>
      </aside>
    );
    if (job?.phase !== "interrupted") return null;
    return (
      <aside key={id} aria-label="Interrupted export" className="export-interruption-strip">
        <ExportInterruptionMessage job={job} />
        <div className="ml-auto flex items-center gap-2"><ExportInterruptionActions job={job} /></div>
      </aside>
    );
  });
}
