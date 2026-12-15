import { useEffect, useState } from "react";
import { isDesktop } from "../../lib/desktop";
import { useProblemReport } from "../../lib/problemReportStore";

/** Each new measurement clears the previous prompt and starts a fresh minute. */
export function SlowProgressReport({ progress }: { progress: string | number }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!isDesktop()) return;
    const timer = window.setTimeout(() => setVisible(true), 60_000);
    return () => {
      window.clearTimeout(timer);
      setVisible(false);
    };
  }, [progress]);
  if (!visible) return null;
  return (
    <span className="mt-1 block text-xs text-muted">
      Taking longer than expected?{" "}
      <button type="button" className="inline-block cursor-pointer font-medium hover:text-fg hover:underline"
        data-log-control="report-problem" onClick={e => { e.stopPropagation(); useProblemReport.getState().show(); }}>
        Report a problem
      </button>
    </span>
  );
}
