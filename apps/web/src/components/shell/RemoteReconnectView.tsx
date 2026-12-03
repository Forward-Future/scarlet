import { useEffect, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { clock as clockLabel, relTime } from "../../lib/format";
import type { RemoteProjectSnapshot } from "../../lib/remoteSnapshot";
import { useUiStore } from "../../stores/ui";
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

const WAVE_BARS = 54;
const GENERIC_DEVICE = "Linked device";

function savedWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = Number(localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return Math.round(raw);
  } catch { /* Ignore storage errors. */ }
  return fallback;
}

function hostLabel(name: string, snapshot: RemoteProjectSnapshot | null): string {
  if (name && name !== GENERIC_DEVICE) return name;
  if (snapshot?.deviceName && snapshot.deviceName !== GENERIC_DEVICE) return snapshot.deviceName;
  return "";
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

function RememberedWorkspace({ snapshot, beta }: { snapshot: RemoteProjectSnapshot | null; beta: boolean }) {
  const chatWidth = savedWidth("scarlet.simpleChatWidth", beta ? 340 : 400, 320, 520);
  const reviewWidth = savedWidth("scarlet.simpleReviewWidth", 340, 220, 460);
  const hasFull = !!snapshot?.full;
  const duration = snapshot?.duration ?? 0;
  const playhead = snapshot?.playhead ?? 0;
  const playheadPct = duration > 0 ? Math.max(0, Math.min(100, (playhead / duration) * 100)) : 0;
  const aspect = snapshot && snapshot.width > 0 && snapshot.height > 0
    ? `${snapshot.width} / ${snapshot.height}`
    : "16 / 9";
  const clips = snapshot?.clips.length
    ? snapshot.clips
    : duration > 0
      ? [{ start: 0, end: duration }]
      : [];

  return (
    <div className="remote-reconnect-backdrop" aria-hidden="true" inert>
      {/* Chat column */}
      <div className="rr-chat" style={{ width: chatWidth }}>
        <div className="rr-head">
          <span className="rr-head-icon">
            <span className="rotate-180 inline-flex"><Icon name="arrow" size={13} /></span>
          </span>
          <div className="rr-head-tools">
            <span className="rr-head-pill" />
            <span className="rr-head-icon"><Icon name="film" size={14} /></span>
            <span className="rr-head-icon"><Icon name="more" size={14} /></span>
          </div>
        </div>
        <div className="rr-chat-body">
          {hasFull && snapshot.turns.length > 0 ? (
            snapshot.turns.map(turn => (
              <div key={turn.id} className="rr-turn">
                <div className="rr-bubble">{turn.prompt}</div>
                {turn.reply && (
                  <div className="rr-reply">
                    <p>{turn.reply}</p>
                    {turn.replyPill && (
                      <span className="rr-jump-pill">
                        <svg width="8" height="8" viewBox="0 0 10 10"><path d="M2.2 1.4 8.6 5 2.2 8.6z" fill="currentColor" /></svg>
                        <span>{turn.replyPill}</span>
                      </span>
                    )}
                  </div>
                )}
              </div>
            ))
          ) : hasFull ? (
            <p className="rr-empty">
              {snapshot.hasMedia ? "Ask Scarlet to edit your video." : "Say what you want to make, or drop files here to attach them."}
            </p>
          ) : (
            <>
              <div className="rr-skel-bubble" />
              <div className="rr-skel-lines">
                <span className="rr-skel-line" style={{ width: "84%" }} />
                <span className="rr-skel-line" style={{ width: "62%" }} />
              </div>
            </>
          )}
        </div>
        <div className="rr-composer">
          <div className="rr-composer-box">
            <span>Describe an edit, / skills</span>
          </div>
        </div>
      </div>

      {/* Edits column (3-column default layout) */}
      {beta && (
        <div className="rr-edits" style={{ width: reviewWidth }}>
          <div className="rr-head">
            <span>Needs review</span>
            {(snapshot?.needsCount ?? 0) > 0 && <span className="rr-edits-count">{snapshot!.needsCount}</span>}
          </div>
          <div className="rr-edits-scroll">
            {hasFull ? (
              <>
                {snapshot.needsRows.length > 0 && (
                  <ol className="rr-edit-list">
                    {snapshot.needsRows.map(row => (
                      <li key={row.key} className="rr-edit-row">
                        <span className={row.needs ? "rr-edit-time is-need" : "rr-edit-time"}>{row.time}</span>
                        <span className="rr-edit-label">{row.label}</span>
                        {row.value && <span className="rr-edit-val">{row.value}</span>}
                      </li>
                    ))}
                  </ol>
                )}
                {snapshot.safeCount > 0 && (
                  <div className={snapshot.needsRows.length === 0 ? "rr-edits-sep is-first" : "rr-edits-sep"}>
                    <span>Safe edits ({snapshot.safeCount})</span>
                    <span>Keep {snapshot.safeCount} safe {snapshot.safeCount === 1 ? "edit" : "edits"}</span>
                  </div>
                )}
                {snapshot.needsRows.length === 0 && snapshot.safeCount === 0 ? (
                  <p className="rr-empty">
                    {snapshot.doneCount > 0 || snapshot.workingCount > 0 ? "Nothing waits on you." : "Edits Scarlet makes show up here."}
                  </p>
                ) : (
                  <p className="rr-edits-end">That’s everything for now</p>
                )}
              </>
            ) : (
              <div>
                <div className="rr-skel-row"><i /><span style={{ width: "78%" }} /></div>
                <div className="rr-skel-row"><i /><span style={{ width: "64%" }} /></div>
                <div className="rr-skel-row"><i /><span style={{ width: "72%" }} /></div>
              </div>
            )}
          </div>
          <div className="rr-edits-foot">
            <div className={snapshot?.workingCount ? "rr-sec" : "rr-sec is-none"}>
              <span>Working</span><b>{snapshot?.workingCount ?? 0}</b>
            </div>
            <div className={snapshot?.doneCount ? "rr-sec" : "rr-sec is-none"}>
              <span>Done</span><b>{snapshot?.doneCount ?? 0}</b>
            </div>
          </div>
        </div>
      )}

      {/* Player & Timeline column */}
      <div className="rr-stage">
        <div className="rr-viewport">
          <div className="rr-frame" style={{ "--rr-aspect": aspect } as CSSProperties}>
            {snapshot?.posterDataUrl ? (
              <img src={snapshot.posterDataUrl} alt="" className="rr-poster" />
            ) : (
              <div className="rr-frame-empty">
                <Icon name="film" size={30} />
                {snapshot?.projectName && <span>{snapshot.projectName}</span>}
              </div>
            )}
          </div>
        </div>

        <div className="rr-timeline">
          <div className="rr-ruler">
            <span>0:00</span>
            {duration > 0 && <span>{clockLabel(duration / 2)}</span>}
            {duration > 0 && <span>{clockLabel(duration)}</span>}
          </div>
          <div className="rr-lanes">
            <div className="rr-filmstrip">
              {duration > 0 && clips.map((clip, i) => {
                const left = (clip.start / duration) * 100;
                const width = Math.max(0.8, ((clip.end - clip.start) / duration) * 100);
                return (
                  <span key={i} className="rr-clip" style={{ left: `${left}%`, width: `calc(${width}% - 2px)` }} />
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
            <span>
              {clockLabel(playhead)}
              {duration > 0 && <span className="rr-clock-dim"> / {clockLabel(duration)}</span>}
            </span>
            <span className="rr-clock-dim">Fit</span>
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
  const beta = useUiStore(s => s.newLayout);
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
      <RememberedWorkspace snapshot={snapshot} beta={beta} />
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
