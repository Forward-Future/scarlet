import { useNavigate } from "react-router-dom";
import { Icon } from "../ui/primitives";
import { useAppUpdate } from "../../lib/appUpdate";
import { useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { updateSource } from "../../lib/updateStatus";
import { usePublishedUpdate, useReleaseChecks } from "../../lib/publishedUpdate";

const RING_R = 5.25;
const RING = 2 * Math.PI * RING_R;

export type UpdateTone = "ok" | "warn" | "busy" | "idle";

/** The header, editor menu and Settings sidebar all reflect the same update status. */
export function useUpdateMenu() {
  const local = useAppUpdate();
  const others = useOtherComputersUpdate();
  useReleaseChecks(updateSource() ? null : __SCARLET_RELEASE_CHANNEL__);
  const published = usePublishedUpdate();

  const localReady = local.canInstall;
  const publishedReady = !localReady && !local.updating && !local.restarting && !!published;
  const readyTotal = others.ready.length + Number(localReady || publishedReady);
  const available = readyTotal > 0;
  const error = local.error || others.error || others.computers.find(c => c.error)?.error || undefined;
  const restartingPeers = others.computers.filter(c => c.restarting);
  const peersRestarting = others.asking || restartingPeers.length > 0;
  const preparingPeers = others.computers.filter(
    c => !c.ready && !c.restarting && !c.blocked && !c.unavailable && !c.error && c.preparingPercent != null,
  );
  const progress = local.updating ? local.percent
    : preparingPeers.length === 1 ? preparingPeers[0]!.preparingPercent!
    : undefined;
  const singleReadyVersion = readyTotal !== 1 ? null
    : localReady ? (local.release ? local.ready : null)
    : publishedReady ? published!.version
    : others.ready[0]?.release ? others.ready[0].ready : null;

  let tone: UpdateTone = "idle";
  let label = "";
  let menuValue: string | undefined;
  let ariaLabel = "Scarlet updates";
  let title = "Check for Scarlet updates";
  let showSpinner = false;

  if (local.restarting) {
    tone = "busy";
    label = "Restarting…";
    menuValue = "Restarting…";
    ariaLabel = "Restarting Scarlet";
    title = "Restarting Scarlet to install update…";
    showSpinner = true;
  } else if (error) {
    tone = "warn";
    label = "Update issue";
    menuValue = "Issue";
    ariaLabel = "Scarlet update issue";
    title = error;
  } else if (available) {
    tone = "ok";
    label = "Update Scarlet";
    menuValue = readyTotal > 1 ? `${readyTotal} ready` : singleReadyVersion ? `v${singleReadyVersion}` : "Ready";
    ariaLabel = label;
    if (localReady && others.ready.length === 0) {
      title = local.release ? `Scarlet v${local.ready} is ready to install` : "Scarlet update is ready to install";
    } else if (publishedReady && others.ready.length === 0) {
      title = `Scarlet v${published!.version} is available to download`;
    } else if (!localReady && !publishedReady && others.ready.length === 1) {
      const peer = others.ready[0]!;
      title = peer.release ? `Scarlet v${peer.ready} is ready on ${peer.name}` : `Scarlet update is ready on ${peer.name}`;
    } else if ((localReady || publishedReady) && others.ready.length === 1) {
      title = `Scarlet updates ready on this computer and ${others.ready[0]!.name}`;
    } else {
      title = `Scarlet updates ready on ${readyTotal} computers`;
    }
    if (local.updating) title = `${title} · Updating here (${local.percent}%)`;
  } else if (peersRestarting) {
    tone = "busy";
    label = "Updating…";
    menuValue = "Updating…";
    ariaLabel = "Updating Scarlet";
    title = restartingPeers.length === 1 ? `Restarting Scarlet on ${restartingPeers[0]!.name}…` : "Updating Scarlet on your computers…";
    showSpinner = true;
  } else if (local.updating || preparingPeers.length > 0) {
    tone = "busy";
    label = progress != null ? `Updating ${progress}%` : "Updating…";
    menuValue = label;
    ariaLabel = "Updating Scarlet";
    if (local.updating) {
      title = local.release ? `Downloading Scarlet v${local.updating.revision} · ${local.percent}%` : `Preparing Scarlet update · ${local.percent}%`;
    } else if (preparingPeers.length === 1) {
      const peer = preparingPeers[0]!;
      title = `Preparing Scarlet update on ${peer.name} · ${peer.preparingPercent}%`;
    } else {
      title = `Preparing Scarlet updates on ${preparingPeers.length} computers`;
      showSpinner = true;
    }
  }

  return {
    visible: tone !== "idle",
    tone,
    label,
    menuValue,
    ariaLabel,
    title,
    error,
    progress,
    showSpinner,
  };
}

function UpdateProgressRing({ percent }: { percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent));
  // Keep 0% clean without a stray round-cap dot; once progress moves, keep a crisp visible arc.
  const shown = clamped > 0 ? Math.max(3, clamped) : 0;
  return <svg className="update-button-ring" viewBox="0 0 14 14" aria-hidden="true">
    <circle className="update-button-ring-track" cx="7" cy="7" r={RING_R} />
    <circle
      className="update-button-ring-arc"
      cx="7"
      cy="7"
      r={RING_R}
      strokeDasharray={RING}
      strokeDashoffset={RING * (1 - shown / 100)}
      style={shown === 0 ? { opacity: 0 } : undefined}
    />
  </svg>;
}

export function UpdateShortcut({ updates, readyOnly = false }: {
  updates: ReturnType<typeof useUpdateMenu>;
  readyOnly?: boolean;
}) {
  const navigate = useNavigate();
  if (!updates.visible || (readyOnly && updates.tone !== "ok")) return null;
  const { tone, label, ariaLabel, title, progress, showSpinner } = updates;
  const toneClass = tone === "ok" ? "is-ready" : tone === "warn" ? "is-warn" : "is-busy";
  const busyPercent = tone === "busy" && !showSpinner && progress != null;

  return <button
    type="button"
    className={`update-trigger ${toneClass}`}
    data-tauri-drag-region="false"
    aria-label={ariaLabel}
    aria-description={title !== ariaLabel ? title : undefined}
    onClick={() => void navigate("/settings#updates")}
  >
    {showSpinner ? <span className="update-trigger-spinner" aria-hidden="true" />
      : busyPercent ? <UpdateProgressRing percent={progress} />
      : <Icon name="update" size={14} />}
    {busyPercent ? (
      <span className="update-trigger-text">
        <span className="update-trigger-label">Updating</span>
        {" "}
        <span className="update-trigger-pct">{progress}%</span>
      </span>
    ) : <span className="update-trigger-text">{label}</span>}
  </button>;
}

export function UpdateButton() {
  return <UpdateShortcut updates={useUpdateMenu()} />;
}
