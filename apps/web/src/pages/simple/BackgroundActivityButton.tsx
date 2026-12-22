import { useBackgroundActivity, type BackgroundActivityItem } from "../../components/media/MediaMenuItems";
import { useMediaProcessing } from "../../components/media/useMediaProcessing";
import { Dropdown } from "../../components/shell/Dropdown";
import { Icon, InlineError } from "../../components/ui/primitives";

const RING_R = 5.6;
const RING = 2 * Math.PI * RING_R;

type RingMode = "progress" | "spinning" | "idle" | "paused";

function ActivityRing({ mode, progress }: { mode: RingMode; progress?: number }) {
  if (mode === "paused") {
    return <svg className="activity-ring-paused" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" aria-hidden="true">
      <path d="M5.5 3.75v8.5M10.5 3.75v8.5" />
    </svg>;
  }
  if (mode === "spinning") {
    return <svg className="activity-ring is-spinning" viewBox="0 0 16 16" aria-hidden="true">
      <circle className="activity-ring-track" cx="8" cy="8" r={RING_R} />
      <circle className="activity-ring-arc is-soft" cx="8" cy="8" r={RING_R}
        strokeDasharray={RING} strokeDashoffset={RING * 0.76} />
    </svg>;
  }
  const clamped = mode === "progress" ? Math.max(0, Math.min(100, (progress ?? 0) * 100)) : 0;
  // Keep 0% clean without a stray round-cap dot; once progress moves, keep a crisp visible arc.
  const shown = clamped > 0 ? Math.max(3, clamped) : 0;
  return <svg className="activity-ring" viewBox="0 0 16 16" aria-hidden="true">
    <circle className="activity-ring-track" cx="8" cy="8" r={RING_R} />
    <circle className="activity-ring-arc" cx="8" cy="8" r={RING_R}
      strokeDasharray={RING} strokeDashoffset={RING * (1 - shown / 100)}
      style={shown === 0 ? { opacity: 0 } : undefined} />
  </svg>;
}

function summarizePill(items: readonly BackgroundActivityItem[]): {
  ring: RingMode;
  progress?: number;
  label: string;
  percent?: string;
  countText: string;
  tone: "running" | "soft" | "count" | "muted";
} {
  const running = items.filter(i => i.state === "running");
  const held = items.filter(i => i.state === "held");
  const queued = items.filter(i => i.state === "queued");
  const countParts: string[] = [];
  if (running.length > 0) countParts.push(`${running.length} running`);
  if (held.length > 0) countParts.push(`${held.length} waiting`);
  if (queued.length > 0) countParts.push(`${queued.length} queued`);
  const countText = countParts.join(" · ") || "Paused";

  if (running.length === 0) {
    if (held.length > 0) {
      return { ring: "idle", label: held.length === 1 ? "Waiting" : `${held.length} waiting`, countText, tone: "muted" };
    }
    if (queued.length > 0) {
      return { ring: "idle", label: queued.length === 1 ? "Queued" : `${queued.length} queued`, countText, tone: "muted" };
    }
    return { ring: "paused", label: "Paused", countText, tone: "muted" };
  }

  if (running.length === 1) {
    const only = running[0]!;
    if (only.pillPercent) {
      return { ring: "progress", progress: only.progress, label: only.pillLabel, percent: only.pillPercent, countText, tone: "running" };
    }
    const label = only.pillLabel.endsWith("…") ? only.pillLabel : `${only.pillLabel}…`;
    return { ring: "spinning", label, countText, tone: "soft" };
  }

  const anyMoving = running.some(i => i.pillPercent != null);
  if (!anyMoving) {
    const label = running.every(i => i.kind !== "export") ? "Preparing…" : "Starting…";
    return { ring: "spinning", label, countText, tone: "soft" };
  }
  const combined = running.reduce((sum, item) => sum + (item.progress ?? 0), 0) / running.length;
  return { ring: "progress", progress: combined, label: `${running.length} running`, countText, tone: "count" };
}

function ActivityBar({ item }: { item: BackgroundActivityItem }) {
  if (item.progress == null) {
    if (item.state === "running") {
      return <div className="activity-bar is-unknown" role="progressbar" aria-label={item.label} aria-valuemin={0} aria-valuemax={100}>
        <span />
      </div>;
    }
    return <div className="activity-bar" aria-hidden="true" />;
  }
  const raw = Math.max(0, Math.min(100, item.progress * 100));
  const valueNow = Math.round(raw);
  return <div className="activity-bar" role="progressbar" aria-label={item.label}
    aria-valuenow={valueNow} aria-valuemin={0} aria-valuemax={100}>
    <span style={raw <= 0 ? { width: "0%", opacity: 0 } : { width: `${raw}%` }} />
  </div>;
}

/**
 * Isolated so ticking background progress only re-renders this pill (and its open popover), leaving the rest of the
 * header, Media button, More menu, chat and video player untouched.
 */
export function BackgroundActivityButton({ importing, onOpenMedia, onOpenExport }: {
  importing: number;
  onOpenMedia(): void;
  onOpenExport(): void;
}) {
  const { items, description } = useBackgroundActivity(importing);
  const processing = useMediaProcessing();

  if (items.length === 0) return null;

  const pill = summarizePill(items);
  const hasMedia = items.some(i => i.target === "media");
  const hasExport = items.some(i => i.target === "export");
  const showFooter = processing.available || hasMedia || hasExport;
  const triggerClass = `activity-trigger${pill.tone === "muted" ? " is-muted" : ""}`;

  return <Dropdown floating align="left" width={240} label="Background activity"
    description={description} previewOnHover triggerClass={triggerClass}
    button={<>
      <ActivityRing mode={pill.ring} progress={pill.progress} />
      <span className="activity-pill-text">
        <span className={`activity-pill-label${pill.tone === "count" ? " is-strong" : ""}`}>{pill.label}</span>
        {pill.percent && <span className="activity-pill-pct">{pill.percent}</span>}
      </span>
    </>}>
    {close => <div className="activity-panel" role="presentation">
      <div className="activity-panel-head" role="presentation">
        <strong>Background activity</strong>
        <span>{pill.countText}</span>
      </div>
      <div className="activity-panel-list" role="presentation">
        {items.map(item => <div key={item.id} role="presentation" className={`activity-job is-${item.state}`} title={item.tooltip}>
          <div className="activity-job-row">
            <span className="activity-job-main">
              <span className="activity-job-name">{item.label}</span>
              {item.detail && <span className="activity-job-sub" title={item.detail}>{item.detail}</span>}
            </span>
            {hasMedia && item.target === "export" && <button type="button" role="menuitem" className="activity-row-link"
              onClick={() => { close(); onOpenExport(); }}>Open</button>}
            <span className="activity-job-status">{item.statusText}</span>
          </div>
          <ActivityBar item={item} />
        </div>)}
      </div>
      {processing.error && <InlineError>{processing.error}</InlineError>}
      {showFooter && <div className="activity-panel-foot" role="presentation">
        {processing.available
          ? <button type="button" role="menuitem" className="activity-foot-btn" disabled={processing.busy}
              onClick={() => { void processing.toggle(); }}>{processing.label}</button>
          : <span />}
        {hasMedia
          ? <button type="button" role="menuitem" className="activity-foot-btn is-link"
              onClick={() => { close(); onOpenMedia(); }}>
              Open Media<Icon name="chevron" size={12} />
            </button>
          : hasExport && <button type="button" role="menuitem" className="activity-foot-btn is-link"
              onClick={() => { close(); onOpenExport(); }}>
              Open Export<Icon name="chevron" size={12} />
            </button>}
      </div>}
    </div>}
  </Dropdown>;
}
