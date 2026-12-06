import { describeLibrarySync, type SyncDisplay, type SyncQuery } from "../../lib/librarySync";
import { Icon } from "./primitives";

/** Renders a precomputed quiet monochrome sync status (amber only when out of sync). */
export function SyncStatusView({ display, label, className = "" }: {
  display: SyncDisplay;
  /** Optional text override (e.g. a fuller quiet caption in the Transitions panel). */
  label?: string;
  className?: string;
}) {
  const text = label ?? display.label;
  const cls = `sync-status${display.tone === "warn" ? " is-warn" : ""}${display.tone === "busy" ? " is-busy" : ""}${className ? ` ${className}` : ""}`;
  return (
    <span className={cls} title={display.title} data-sync-state={display.state}>
      {display.tone === "warn"
        ? <span className="sync-status-dot" aria-hidden />
        : <span className="sync-status-icon" aria-hidden><Icon name="sync" size={11} /></span>}
      <span>{text}</span>
    </span>
  );
}

/** Live synced-library status indicator. Renders nothing on single-computer setups. */
export function SyncStatus({ query, label, className }: {
  query: SyncQuery;
  label?: string;
  className?: string;
}) {
  const display = describeLibrarySync(query);
  if (!display) return null;
  return <SyncStatusView display={display} label={label} className={className} />;
}
