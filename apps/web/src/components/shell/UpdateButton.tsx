import { useEffect, useState } from "react";
import { useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import { Icon, Modal } from "../ui/primitives";
import { UpdateActions, ComputerUpdates, readyCount } from "./ComputerUpdates";
import { useAppUpdate } from "../../lib/appUpdate";
import { useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { desktop } from "../../lib/desktop";
import { updateSource } from "../../lib/updateStatus";
import { usePublishedUpdate, useReleaseChecks } from "../../lib/publishedUpdate";

const RING = 2 * Math.PI * 5;
const MOST_CHANGES = 6;

// What each build's changelog adds to this one's, read once per build from the updater's checkout.
const changes = new Map<string, Promise<string[]>>();
function changesIn(revision: string) {
  let read = changes.get(revision);
  if (!read) {
    // Nothing read is not kept: the updater can name a build before its checkout has fetched it.
    // Leave the bundled release history out of startup until there's an update to compare.
    read = desktop.updateChangelog(revision).then(async text => {
      if (!text) return;
      const { changesSince, parseChangelog, plainChange } = await import("../../lib/changelog");
      return changesSince(parseChangelog(text)).map(plainChange);
    }).catch(() => undefined)
      .then(list => { if (!list) changes.delete(revision); return list ?? []; });
    changes.set(revision, read);
  }
  return read;
}
/** How long the dialog waits before reading again a build's changelog that wasn't there yet, and how many times. */
const REREAD_MS = 15_000, REREADS = 8;

function useChanges(revision: string) {
  const [found, setFound] = useState<{ revision: string; changes: string[] } | null>(null);
  const [reread, setReread] = useState(0);
  useEffect(() => setReread(0), [revision]);
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void changesIn(revision).then(list => {
      if (!current) return;
      setFound({ revision, changes: list });
      if (!changes.has(revision) && reread < REREADS) timer = setTimeout(() => setReread(n => n + 1), REREAD_MS);
    });
    return () => { current = false; clearTimeout(timer); };
  }, [revision, reread]);
  return found?.revision === revision ? found.changes : [];
}

function UpdateNews({ revision }: { revision: string }) {
  const news = useChanges(revision);
  if (!news.length) return null;
  return <div className="update-hint-news">
    <span className="update-hint-news-title">What’s new</span>
    <ul>{news.slice(0, MOST_CHANGES).map((change, i) => <li key={i}>{change}</li>)}</ul>
    {news.length > MOST_CHANGES && <span>And {news.length - MOST_CHANGES} more in Settings › About once it’s installed.</span>}
  </div>;
}

export type UpdateTone = "ok" | "warn" | "busy" | "idle";

/** The header and editor menu keep checking even with the dialog closed. */
export function useUpdateMenu() {
  const local = useAppUpdate();
  const others = useOtherComputersUpdate();
  useReleaseChecks(updateSource() ? null : __SCARLET_RELEASE_CHANNEL__);
  const published = usePublishedUpdate();

  const localReady = local.canInstall;
  const publishedReady = !localReady && !local.updating && !local.restarting && !!published;
  const count = readyCount({ local, others });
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
    label = readyTotal > 1 ? `Update Scarlet (${readyTotal})` : "Update Scarlet";
    menuValue = readyTotal > 1 ? `${readyTotal} ready` : singleReadyVersion ? `v${singleReadyVersion}` : "Ready";
    ariaLabel = readyTotal > 1 ? `Update Scarlet (${readyTotal})` : "Update Scarlet";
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
    available,
    error,
    count,
    readyTotal,
    progress,
    showSpinner,
    refresh: others.visible ? others.refresh : undefined,
  };
}

function UpdateProgressRing({ percent }: { percent: number }) {
  return <svg className="update-button-ring" viewBox="0 0 14 14" aria-hidden="true">
    <circle cx="7" cy="7" r="5" />
    <circle cx="7" cy="7" r="5" strokeDasharray={RING} strokeDashoffset={RING * (1 - percent / 100)} />
  </svg>;
}

export function UpdateShortcut({ updates, onClick }: { updates: ReturnType<typeof useUpdateMenu>; onClick: () => void }) {
  if (!updates.visible) return null;
  const { tone, label, ariaLabel, title, progress, showSpinner } = updates;
  const toneClass = tone === "ok" ? " is-ready" : tone === "warn" ? " is-warn" : " is-busy";
  return <button type="button" className={`update-trigger${toneClass}`} aria-haspopup="dialog"
    aria-label={ariaLabel} aria-description={title !== ariaLabel ? title : undefined} title={title} onClick={onClick}>
    {showSpinner ? <span className="update-trigger-spinner" aria-hidden="true" />
      : tone === "busy" && progress != null ? <UpdateProgressRing percent={progress} />
      : <Icon name="update" size={14} />}
    <span>{label}</span>
  </button>;
}

export function UpdatesDialog({ onClose }: { onClose: () => void }) {
  const local = useAppUpdate();
  const others = useOtherComputersUpdate();
  const check = useLocalUpdateCheck(local);
  const revision = local.updating?.revision ?? local.ready ?? others.ready[0]?.ready;
  useEffect(() => local.clearRefusal, [local.clearRefusal]);
  return <Modal open title="Scarlet updates"
    headerAction={<UpdateActions local={local} others={others} check={check} />}
    onClose={() => { local.clearRefusal(); onClose(); }} focusSelf>
    <ComputerUpdates local={local} others={others} check={check} showHeading={false} />
    {revision && <UpdateNews revision={revision} />}
  </Modal>;
}

/** Outside the editor the header owns the dialog. Opening it only reads update status. */
export function UpdateButton({ hidden = false }: { hidden?: boolean }) {
  const updates = useUpdateMenu();
  const [open, setOpen] = useState(false);
  return <>
    {!hidden && <UpdateShortcut updates={updates} onClick={() => { void updates.refresh?.(); setOpen(true); }} />}
    {open && <UpdatesDialog onClose={() => setOpen(false)} />}
  </>;
}
