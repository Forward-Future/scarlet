import { useEffect, useMemo, useState } from "react";
import type { ConnectorAction } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { connectors, watchConnectorImports, type ConnectorImport } from "../../lib/connectors";
import { fmtBytes } from "../../lib/format";
import { ReportLink } from "../shell/ReportLink";
import { SlowProgressReport } from "../shell/SlowProgressReport";
import { InlineError } from "../ui/primitives";

export function ConnectorProgress({ projectId, device, provider, onActiveChange }: {
  projectId: string; device?: string | null; provider?: "google-photos"; onActiveChange?: (active: boolean) => void;
}) {
  const name = provider === "google-photos" ? "Google Photos" : "Google Drive";
  const connector = useMemo(() => provider ? connectors(null, provider) : connectors(device), [device, provider]);
  const [jobs, setJobs] = useState<ConnectorImport[]>([]);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    setJobs([]);
    setError("");
    onActiveChange?.(false);
  }, [projectId, device, onActiveChange]);
  useEffect(() => watchConnectorImports(() => setRevision(n => n + 1)), []);
  useEffect(() => {
    let disposed = false;
    let timer: number;
    const read = async () => {
      let delay = 15000;
      try {
        const list = await connector.list(projectId);
        if (disposed) return;
        setJobs(list);
        onActiveChange?.(list.length > 0);
        if (list.some(job => job.state === "downloading" || job.state === "queued")) delay = 900;
      } catch {
        // A lost link or an older project computer must not interrupt ordinary file imports.
      }
      if (!disposed) timer = window.setTimeout(read, delay);
    };
    void read();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [projectId, connector, revision, onActiveChange]);
  const change = async (id: string, action: ConnectorAction) => {
    setError("");
    try { await connector.change(projectId, id, action); }
    catch (e) { setError(errorMessage(e)); }
    finally { setRevision(n => n + 1); }
  };

  if (!jobs.length) return null;
  return <section aria-label={`${name} imports`} className="space-y-3 mb-4">
    {jobs.map(job => {
      const retry = job.state === "failed";
      const resume = job.state === "paused" || retry;
      const known = job.size > 0;
      const progress = known ? Math.min(100, Math.floor(job.received * 100 / job.size)) + "% · " + fmtBytes(job.received) + " of " + fmtBytes(job.size)
        : job.received ? fmtBytes(job.received) : resume ? "" : "Downloading…";
      const status = retry ? job.error : job.state === "queued" ? "Queued" : [resume && "Paused", progress].filter(Boolean).join(" · ");
      return <div key={job.id} className="space-y-1">
        <div className="flex items-center gap-2 text-[13px]">
          <span className="truncate flex-1" title={job.name}>{job.name}</span>
          {!(retry && provider === "google-photos") && <button type="button" className="btn-quiet text-[12px]" onClick={() => void change(job.id, resume ? "resume" : "pause")}>
            {retry ? "Retry" : resume ? "Resume" : "Pause"}</button>}
          <button type="button" className="btn-quiet text-[12px]" onClick={() => void change(job.id, "cancel")}>Cancel</button>
        </div>
        <div className="text-[12px] text-muted">{name}{job.transcoded && " transcode"} · {status}</div>
        {!retry && <progress aria-label={job.name} className="activity-progress" value={known ? job.received : undefined} max={known ? job.size : undefined} />}
        {job.state === "downloading" && (!known || job.received < job.size) && <SlowProgressReport progress={job.received} />}
        {retry && <ReportLink about={`${name} import failed${job.error ? `: ${job.error}` : ""}`} />}
      </div>;
    })}
    <InlineError>{error}</InlineError>
  </section>;
}
