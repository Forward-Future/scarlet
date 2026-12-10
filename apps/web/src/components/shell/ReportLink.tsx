import { useState } from "react";
import { desktop, isDesktop } from "../../lib/desktop";
import { errorMessage } from "../../lib/requestError";
import { fileBaseName } from "../../lib/fileName";
import { reportWords, useProblemReport } from "../../lib/problemReportStore";
import { REPORT_PROBLEM_BINDING, shortKeyLabel } from "../../lib/shortcutLabels";
import { ReportLogs } from "./ReportLogs";

type Phase =
  | { phase: "idle" }
  | { phase: "sending" }
  | { phase: "sent"; id: string; reference: string }
  | { phase: "failed"; error: string }
  | { phase: "saving" }
  | { phase: "saved"; path: string };

export function ReportLink({ about, className = "btn-quiet", label = "Report this problem" }: { about: string; className?: string; label?: string }) {
  const [includeLogs, setIncludeLogs] = useState(true);
  const [state, setState] = useState<Phase>({ phase: "idle" });
  const detailed = useProblemReport(s => state.phase === "sent" && s.detailed.includes(state.id));
  if (!isDesktop()) return null;

  const send = async () => {
    setState({ phase: "sending" });
    try {
      const { id, reference } = await desktop.sendProblemReport(reportWords("", includeLogs, about));
      setState({ phase: "sent", id, reference });
    } catch (e) {
      setState({ phase: "failed", error: errorMessage(e) });
    }
  };
  const save = async () => {
    setState({ phase: "saving" });
    try {
      const path = await desktop.saveProblemReport(reportWords("", includeLogs, about));
      setState({ phase: "saved", path });
      await desktop.revealPath(path).catch(() => undefined);
    } catch (e) {
      setState({ phase: "failed", error: errorMessage(e) });
    }
  };

  const logs = <ReportLogs compact checked={includeLogs} onChange={setIncludeLogs} />;
  switch (state.phase) {
    case "idle":
      return <span className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1">
        <button type="button" className={className} data-log-control="report-problem" title="Send a report of this to the Scarlet team"
          onClick={(e) => { e.stopPropagation(); void send(); }}>{label}</button>
        <kbd className="kbd text-muted" title="Open the report form">{shortKeyLabel(REPORT_PROBLEM_BINDING)}</kbd>
        {logs}
      </span>;
    case "sending":
    case "saving":
      return <span className="report-status" role="status">{state.phase === "sending" ? "Sending report…" : "Saving…"}</span>;
    case "sent":
      return <span className="report-status" role="status" title={`Reference ${state.reference}`}>
        <span>{detailed ? "Report sent with your note" : "Report sent"}</span>
        {!detailed && <span className="dot-item"><span className="dot-sep" aria-hidden="true"> · </span><button type="button" data-log-control="report-details"
          onClick={(e) => { e.stopPropagation(); useProblemReport.getState().addDetails({ id: state.id, reference: state.reference, about, includeLogs }); }}>Add details</button></span>}
      </span>;
    case "failed":
      return <span className="report-status is-bad" role="alert">
        <span title={state.error} data-log-private>Couldn’t send</span>
        <span className="dot-item"><span className="dot-sep" aria-hidden="true"> · </span><button type="button" onClick={(e) => { e.stopPropagation(); void send(); }}>Try again</button></span>
        <span className="dot-item"><span className="dot-sep" aria-hidden="true"> · </span><button type="button" onClick={(e) => { e.stopPropagation(); void save(); }}>Save as file</button></span>
        {logs}
      </span>;
    case "saved":
      return <span className="report-status is-saved" role="status" title={state.path}>Saved {fileBaseName(state.path)}</span>;
  }
}
