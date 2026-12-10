import type { ReactNode } from "react";
import { ReportLink } from "../shell/ReportLink";
import { SlowProgressReport } from "../shell/SlowProgressReport";
import { Icon } from "../ui/primitives";

/**
 * One job on a Media row, caching or transcribing, as one line: its state in a word or two and, while it runs, a bar
 * and a percent after them. `bar.fraction` is how far along the job is and `bar.percent` the same as it reads; leave
 * them out while that isn't known yet. A finished job stays on the row as a gray tick and its word (`done`), so a
 * line that showed progress doesn't just go.
 */
export function MediaStatusLine({ name, status, bar, quiet = false, watchProgress = true, children }: {
  name: string;
  status: { text: string; tone: "ok" | "busy" | "idle" | "bad" | "done" };
  bar?: { label: string; fraction?: number; percent?: string; progressKey?: string };
  /** A paused or cancelled job may still have its last reading while the engine catches up. */
  watchProgress?: boolean;
  /** Finished healthy jobs stay tucked away visually so Media stays calm; any trailing icon reveals on row hover/focus. */
  quiet?: boolean;
  children?: ReactNode;
}) {
  const said = bar?.percent ? `${status.text} · ${bar.percent}` : status.text;
  const hasAction = Boolean(children);
  const line = <div className={`media-status${bar ? " has-bar" : ""}${bar && hasAction ? " has-action" : ""}${quiet ? " is-quiet-done" : ""}`}>
    <div className="media-cache-line">
      <span className={`media-cache is-${status.tone}`} role="status" aria-label={`${name}: ${said}`}
        title={status.tone === "bad" ? status.text : undefined}>
        {(status.tone === "ok" || status.tone === "done") && <Icon name="check" size={11} />}{status.text}
      </span>
      {!bar && children}
    </div>
    {bar && <progress className="activity-progress" aria-label={bar.label} value={bar.fraction} max={1} />}
    {bar && <span className="media-pct" aria-hidden="true">{bar.percent}</span>}
    {bar && children}
  </div>;
  if (status.tone === "bad") return <>{line}<ReportLink className="simple-link" about={status.text} /></>;
  if (!watchProgress || status.tone !== "busy" || bar?.fraction == null || bar.fraction >= 1) return line;
  // Keep the prompt below the bar, outside the grid holding the percent and Cancel.
  return <>{line}<SlowProgressReport key={bar.progressKey ?? status.text} progress={bar.fraction} /></>;
}
