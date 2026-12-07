import { useEffect, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { clock as clockLabel, relTime } from "../../lib/format";
import type { RemoteProjectSnapshot } from "../../lib/remoteSnapshot";
import { Icon } from "../ui/primitives";
import "./remote-reconnect.css";

export type RemoteReconnectStatus =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "signingIn"
  | "off"
  | "removed";

export interface RemoteReconnectViewProps {
  deviceId: string;
  deviceName: string;
  projectId: string;
  status: RemoteReconnectStatus;
  snapshot: RemoteProjectSnapshot | null;
  lastSeen?: string;
  detail?: string;
  retrying?: boolean;
  feedback?: string;
  onTryNow?: () => void;
  onSignIn?: () => void;
  onGoToProjects?: () => void;
}

/** A project that is only being read shows no card for this long: its computer is there, and nothing was lost. */
const CARD_AFTER_MS = 2500;
/** When the wait on screen began. The window's own wait for the engine and the project's are one wait. */
let waitingSince: number | undefined;

const RAIL_MIN = 320;
const STAGE_MIN = 360;
const WAVE_BARS = 64;
const GENERIC_DEVICE = "Linked device";

function readSavedRailWidth(): number | undefined {
  try {
    const raw = Number(localStorage.getItem("scarlet.conversationsWidth"));
    if (Number.isFinite(raw) && raw >= RAIL_MIN) return raw;
  } catch { /* Ignore storage errors. */ }
  return undefined;
}

function useRailWidth(): number {
  const [available, setAvailable] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 1280));
  const [saved] = useState(readSavedRailWidth);
  useEffect(() => {
    const onResize = () => setAvailable(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const max = Math.max(RAIL_MIN, available - STAGE_MIN);
  return Math.round(Math.max(RAIL_MIN, Math.min(max, saved ?? available * 0.35)));
}

function hostLabel(name: string, snapshot: RemoteProjectSnapshot | null): string {
  if (name && name !== GENERIC_DEVICE) return name;
  if (snapshot?.deviceName && snapshot.deviceName !== GENERIC_DEVICE) return snapshot.deviceName;
  return "";
}

function branchDisplayName(branch?: string): string {
  if (!branch || branch === "main") return "Main";
  return branch;
}

function aspectDisplay(snapshot: RemoteProjectSnapshot | null): string {
  if (snapshot?.aspect && snapshot.aspect !== "custom") return snapshot.aspect;
  if (snapshot && snapshot.width > 0 && snapshot.height > 0) {
    const r = snapshot.width / snapshot.height;
    if (Math.abs(r - 16 / 9) < 0.05) return "16:9";
    if (Math.abs(r - 9 / 16) < 0.05) return "9:16";
    if (Math.abs(r - 1) < 0.05) return "1:1";
    if (Math.abs(r - 4 / 5) < 0.05) return "4:5";
  }
  return "16:9";
}

function AspectRect({ aspect }: { aspect: string }) {
  const [x, y, w, h] = aspect === "9:16"
    ? [4.5, 1.75, 7, 12.5]
    : aspect === "1:1"
      ? [3, 3, 10, 10]
      : aspect === "4:5"
        ? [3.5, 2.25, 9, 11.5]
        : [1.75, 4, 12.5, 8];
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x={x} y={y} width={w} height={h} rx="1.5" />
    </svg>
  );
}

function rulerTicks(duration: number): number[] {
  if (duration <= 0) return [0];
  const stepCandidates = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const step = stepCandidates.find(s => duration / s <= 7) ?? 600;
  const ticks: number[] = [];
  for (let t = 0; t <= duration + 0.001; t += step) ticks.push(t);
  return ticks;
}

function headingFor(status: RemoteReconnectStatus, host: string, hasRemembered: boolean): string {
  switch (status) {
    case "signingIn":
      return host ? `Sign in to reach ${host}` : "Sign in to reconnect";
    case "off":
      return "Computer linking is off";
    case "removed":
      return host ? `${host} is no longer linked` : "Computer is no longer linked";
    case "offline":
    case "reconnecting":
      return host ? `Reconnecting to ${host}…` : "Reconnecting…";
    case "connecting":
      if (hasRemembered) return host ? `Reconnecting to ${host}…` : "Reconnecting…";
      return host ? `Connecting to ${host}…` : "Connecting to linked computer…";
  }
}

function detailFor(status: RemoteReconnectStatus, host: string, hasRemembered: boolean, lastSeen?: string, custom?: string): string | undefined {
  if (custom) return custom;
  const computer = host || "the host computer";
  switch (status) {
    case "signingIn":
      return "Finish signing in to Tailscale in your browser to reconnect to this project.";
    case "off":
      return "Turn on “Your other computers” in Settings to open projects hosted on another computer.";
    case "removed":
      return `Link ${computer} again in Settings to open its projects.`;
    case "offline": {
      const seen = lastSeen ? ` (last seen ${relTime(lastSeen)})` : "";
      return `${host || "That computer"} appears offline${seen}. Scarlet will keep trying automatically.`;
    }
    case "reconnecting":
      return hasRemembered ? undefined : `Waiting for ${computer} to respond…`;
    case "connecting":
      return hasRemembered ? undefined : `Loading this project from ${computer}.`;
  }
}

function RememberedWorkspace({ snapshot, host }: { snapshot: RemoteProjectSnapshot | null; host: string }) {
  const railWidth = useRailWidth();
  const hasFull = !!snapshot?.full;
  const conversationRows = snapshot?.conversationRows ?? [];
  const needsRows = snapshot?.needsRows ?? [];
  const needsCount = snapshot?.needsCount ?? (needsRows.length + conversationRows.length);
  const workingCount = snapshot?.workingCount ?? 0;
  const doneCount = (snapshot?.doneCount ?? 0) + (snapshot?.safeCount ?? 0);
  const hasYouRows = conversationRows.length > 0 || needsRows.length > 0;
  const duration = snapshot?.duration ?? 0;
  const pastHour = duration >= 3600;
  const playhead = snapshot?.playhead ?? 0;
  const playheadPct = duration > 0 ? Math.max(0, Math.min(100, (playhead / duration) * 100)) : 0;
  const width = snapshot && snapshot.width > 0 ? snapshot.width : 16;
  const height = snapshot && snapshot.height > 0 ? snapshot.height : 9;
  const aspect = `${width} / ${height}`;
  const ratio = width / height;
  const aspectLabel = aspectDisplay(snapshot);
  const branchLabel = branchDisplayName(snapshot?.branch);
  const hasVideo = !!snapshot?.hasMedia || duration > 0 || !!snapshot?.posterDataUrl;
  const clips = snapshot?.clips.length
    ? snapshot.clips
    : duration > 0
      ? [{ start: 0, end: duration }]
      : [];
  const ticks = rulerTicks(duration);

  return (
    <div className="remote-reconnect-backdrop" aria-hidden="true" inert>
      {/* Unified Edits and conversations column */}
      <div className="rr-rail" style={{ width: railWidth }}>
        <div className="rr-head">
          <span className="rr-head-icon rr-head-back">
            <span className="rotate-180 inline-flex"><Icon name="arrow" size={13} /></span>
          </span>
          <div className="rr-head-tools">
            <span className="rr-head-pill" />
            <span className="rr-head-icon"><Icon name="film" size={14} /></span>
            <span className="rr-head-icon"><Icon name="more" size={14} /></span>
          </div>
        </div>

        <div className="rr-sec is-heading">
          <span>Needs review</span>
          <b>{needsCount}</b>
        </div>

        <div className="rr-rail-scroll">
          {hasFull ? (
            <>
              {conversationRows.map(row => (
                <div key={row.id} className="rr-conv-row">
                  <span className="rr-poster">
                    <Icon name="chat" size={19} />
                  </span>
                  <span className="rr-row-body">
                    <span className="rr-row-title">{row.title}</span>
                    {(row.status || row.answerTime) && (
                      <span className={row.needs ? "rr-row-meta is-need" : "rr-row-meta"}>
                        {row.question && <span className="rr-ask-dot" />}
                        {row.answerTime && `${row.answerTime} · `}
                        {row.status ?? "Replied"}
                      </span>
                    )}
                  </span>
                  <span className="rr-row-chev"><Icon name="chevron" size={12} /></span>
                </div>
              ))}
              {needsRows.length > 0 && (
                <ol className={pastHour ? "rr-edit-list has-hours" : "rr-edit-list"}>
                  {needsRows.map(row => (
                    <li key={row.key} className="rr-edit-row">
                      <span className="rr-poster">
                        {row.thumbDataUrl ? (
                          <img src={row.thumbDataUrl} alt="" />
                        ) : (
                          <Icon name="film" size={19} />
                        )}
                      </span>
                      <span className="rr-row-body">
                        <span className="rr-row-head">
                          <span className="rr-row-title">{row.label}</span>
                          {row.version && row.version > 0 ? <span className="rr-row-version">v{row.version}</span> : null}
                        </span>
                        <span className="rr-row-meta">
                          <span className="rr-row-time">{row.time}</span>
                          {row.value && row.value !== "Edit" ? <> · {row.value}</> : null}
                        </span>
                      </span>
                    </li>
                  ))}
                </ol>
              )}
              {!hasYouRows && (
                workingCount > 0 || doneCount === 0
                  ? <p className="rr-empty">{workingCount > 0 ? "Nothing waits on you." : "Edits Scarlet makes show up here."}</p>
                  : <p className="rr-edits-end">That’s everything for now</p>
              )}
            </>
          ) : (
            <div className="rr-skel-list">
              <div className="rr-skel-row">
                <span className="rr-skel-poster" />
                <span className="rr-skel-text">
                  <i style={{ width: "78%" }} />
                  <b style={{ width: "44%" }} />
                </span>
              </div>
              <div className="rr-skel-row">
                <span className="rr-skel-poster" />
                <span className="rr-skel-text">
                  <i style={{ width: "64%" }} />
                  <b style={{ width: "36%" }} />
                </span>
              </div>
              <div className="rr-skel-row">
                <span className="rr-skel-poster" />
                <span className="rr-skel-text">
                  <i style={{ width: "72%" }} />
                  <b style={{ width: "40%" }} />
                </span>
              </div>
            </div>
          )}
        </div>

        <div className="rr-rail-foot">
          <div className="rr-sec">
            <span>Working</span>
            <b>{workingCount}</b>
            <Icon name="chevron" size={10} />
          </div>
          <div className="rr-sec is-divider">
            <span>Done</span>
            <b>{doneCount}</b>
            <Icon name="chevron" size={10} />
          </div>
        </div>

        <div className="rr-composer">
          <div className="rr-composer-box">
            <span>Describe an edit or ask a question…</span>
            <span className="rr-composer-mic">
              <Icon name="mic" size={14} />
            </span>
          </div>
        </div>
      </div>

      {/* Player & Timeline column */}
      <div className="rr-stage">
        <div className="rr-stage-topbar">
          <div className="rr-topbar-start">
            {hasVideo && (
              <div className="rr-mark-tools">
                <Icon name="pencil" size={13} />
                <Icon name="box" size={13} />
                <Icon name="point" size={13} />
                <span className="rr-mark-sep" />
                <Icon name="undo" size={13} />
                <Icon name="x" size={13} />
              </div>
            )}
          </div>
          {snapshot?.projectName && (
            <div className="rr-topbar-center">
              <span className="rr-project-pill">
                <span className="rr-project-name">{snapshot.projectName}</span>
                {host && (
                  <>
                    <span className="rr-project-sep">·</span>
                    <span className="rr-project-host">{host}</span>
                  </>
                )}
                <span className="rr-project-chev"><Icon name="down" size={11} /></span>
              </span>
            </div>
          )}
          <div className="rr-topbar-end">
            {hasVideo && (
              <span className="rr-version-pill">
                <AspectRect aspect={aspectLabel} />
                <span>{branchLabel}</span>
                <span className="rr-version-sep">·</span>
                <span className="rr-version-aspect">{aspectLabel}</span>
                <span className="rr-version-chev"><Icon name="down" size={11} /></span>
              </span>
            )}
          </div>
        </div>

        <div className="rr-viewport">
          <div className="rr-monitor" style={{ "--rr-aspect": aspect, "--rr-ratio": ratio } as CSSProperties}>
            <div className="rr-frame">
              {snapshot?.posterDataUrl ? (
                <img src={snapshot.posterDataUrl} alt="" className="rr-poster-img" />
              ) : (
                <div className="rr-frame-empty">
                  <Icon name="film" size={30} />
                  {snapshot?.projectName && <span>{snapshot.projectName}</span>}
                </div>
              )}
            </div>
            {hasVideo && (
              <>
                <span className="rr-monitor-playback">
                  <Icon name="play" size={14} />
                </span>
                <span className="rr-monitor-controls">
                  <Icon name="sound" size={14} />
                  <span className="rr-speed">1×</span>
                  <Icon name="down" size={10} />
                  <Icon name="fullscreen" size={13} />
                </span>
              </>
            )}
          </div>
        </div>

        <div className="rr-timeline">
          <div className="rr-ruler">
            {duration > 0 ? (
              ticks.map((t, i) => {
                const offset = t / duration;
                return (
                  <span key={i} className="rr-ruler-tick" style={{ left: `${offset * 100}%` }}>
                    {offset <= 0.9 && <span>{clockLabel(t)}</span>}
                  </span>
                );
              })
            ) : (
              <span className="rr-ruler-tick" style={{ left: "0%" }}><span>0:00</span></span>
            )}
          </div>
          <div className="rr-lanes">
            <div className="rr-filmstrip">
              {duration > 0 && clips.map((clip, i) => {
                const left = (clip.start / duration) * 100;
                const clipWidth = Math.max(0.8, ((clip.end - clip.start) / duration) * 100);
                return (
                  <span key={i} className="rr-clip" style={{ left: `${left}%`, width: `calc(${clipWidth}% - 2px)` }} />
                );
              })}
              {duration > 0 && snapshot?.marks.map((mark, i) => (
                <span key={i} className={mark.need ? "rr-dot is-need" : "rr-dot"}
                  style={{ left: `${Math.max(1, Math.min(99, (mark.time / duration) * 100))}%` }} />
              ))}
            </div>
            <div className="rr-wave">
              {Array.from({ length: WAVE_BARS }, (_, i) => (
                <span key={i} style={{ "--h": `${Math.round(24 + Math.abs(Math.sin(i * 1.45 + 0.5)) * 68)}%` } as CSSProperties} />
              ))}
            </div>
            {duration > 0 && <div className="rr-playhead" style={{ left: `${playheadPct}%` }} />}
          </div>
          <div className="rr-timeline-foot">
            <span className="rr-clock">
              {clockLabel(playhead)}
              {duration > 0 && <span className="rr-clock-dim"> / {clockLabel(duration)}</span>}
            </span>
            <span className="rr-zoom">
              <span>−</span>
              <span className="rr-zoom-track"><i /></span>
              <span>+</span>
              <span className="rr-zoom-fit">Fit</span>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Shown while Scarlet opens or reconnects to a project hosted on another computer.
 * Keeps the last remembered workspace state visible and greyed out underneath a calm reconnecting card
 * with an immediate option to return to Projects.
 */
export function RemoteReconnectView({
  deviceName,
  status,
  snapshot,
  lastSeen,
  detail,
  retrying = false,
  feedback,
  onTryNow,
  onSignIn,
  onGoToProjects,
}: RemoteReconnectViewProps) {
  const [since] = useState(() => waitingSince ?? Date.now());
  const [slow, setSlow] = useState(() => Date.now() - since >= CARD_AFTER_MS);
  useEffect(() => {
    waitingSince = since;
    const timer = window.setTimeout(() => setSlow(true), Math.max(0, since + CARD_AFTER_MS - Date.now()));
    return () => {
      waitingSince = undefined;
      window.clearTimeout(timer);
    };
  }, [since]);
  const host = hostLabel(deviceName, snapshot);
  const hasRemembered = !!snapshot?.full;
  const activeSpin = status === "connecting" || status === "reconnecting" || retrying;
  const showTryNow = !!onTryNow && (status === "offline" || status === "reconnecting");
  const showSignIn = !!onSignIn && status === "signingIn";
  const showSettings = status === "off" || status === "removed";
  const title = headingFor(status, host, hasRemembered);
  const body = detailFor(status, host, hasRemembered, lastSeen, detail);

  return (
    <main className="remote-reconnect" aria-busy={activeSpin || undefined}>
      {/* On macOS the window has no title bar of its own: keep the top 54px draggable. */}
      <div className="remote-reconnect-drag" data-tauri-drag-region="deep" aria-hidden="true" />
      <RememberedWorkspace snapshot={snapshot} host={host} />
      {(status !== "connecting" || slow) && <>
        <div className="remote-reconnect-scrim" aria-hidden="true" />
        <div className="remote-reconnect-center">
          <section className="remote-reconnect-card" role="status" aria-live="polite" aria-label={title}>
            <div className="remote-reconnect-title-row">
              {activeSpin ? (
                <span className="remote-reconnect-spin" aria-hidden="true" />
              ) : (
                <span className={`remote-reconnect-dot${status === "offline" || status === "signingIn" ? " is-warn" : ""}`} aria-hidden="true" />
              )}
              <h1 className="remote-reconnect-title">{title}</h1>
            </div>
            {snapshot?.projectName && (
              <div className="remote-reconnect-project" title={snapshot.projectName}>
                <span>{snapshot.projectName}</span>
              </div>
            )}
            {body && <p className="remote-reconnect-detail">{body}</p>}
            <div className="remote-reconnect-actions">
              {showSignIn && (
                <button type="button" className="btn-primary" disabled={retrying} onClick={onSignIn}>
                  {retrying ? "Opening…" : "Sign in"}
                </button>
              )}
              {showTryNow && (
                <button type="button" className="btn-ghost" disabled={retrying} onClick={onTryNow}>
                  {retrying ? "Reconnecting…" : "Try now"}
                </button>
              )}
              <Link to="/" className={showSignIn ? "btn-ghost" : "btn-primary"} onClick={onGoToProjects}>
                Go to Projects
              </Link>
              {showSettings && (
                <Link to="/settings" className="btn-ghost" onClick={onGoToProjects}>
                  Settings
                </Link>
              )}
            </div>
            {feedback && <p className="remote-reconnect-feedback">{feedback}</p>}
          </section>
        </div>
      </>}
    </main>
  );
}
