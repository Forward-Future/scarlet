import { useCallback, useEffect, useState } from "react";
import { isDesktop } from "../../lib/desktop";
import { useProblemReport } from "../../lib/problemReportStore";

/** Each new measurement clears the previous prompt and starts a fresh minute. */
export function useProgressDelay(progress: string | number | undefined, onDelay?: () => () => void) {
  useEffect(() => {
    if (progress === undefined || !onDelay || !isDesktop()) return;
    let clear: (() => void) | undefined;
    const timer = window.setTimeout(() => { clear = onDelay(); }, 60_000);
    return () => { window.clearTimeout(timer); clear?.(); };
  }, [progress, onDelay]);
}

export function SlowProgressReport({ progress }: { progress: string | number }) {
  const [visible, setVisible] = useState(false);
  const show = useCallback(() => {
    setVisible(true);
    return () => setVisible(false);
  }, []);
  useProgressDelay(progress, show);
  return visible ? <ProgressReportPrompt /> : null;
}

export function ProgressReportPrompt() {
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
