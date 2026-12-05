import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { keyboardFocused } from "../../lib/focusRing";
import { isComposing } from "../../lib/hotkeys";
import { useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import { Icon, Modal } from "../ui/primitives";
import { UpdateActions, ComputerUpdates, readyCount, type UpdateTargets } from "./ComputerUpdates";
import { useAppUpdate } from "../../lib/appUpdate";
import { useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { desktop } from "../../lib/desktop";
import { updateSource } from "../../lib/updateStatus";
import { usePublishedUpdate, useReleaseChecks } from "../../lib/publishedUpdate";

const RING_R = 5.25;
const RING = 2 * Math.PI * RING_R;
const MOST_CHANGES = 6;
const MOST_HOVER_CHANGES = 3;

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
/** How long the panel waits before reading again a build's changelog that wasn't there yet, and how many times. */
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

function UpdateNews({ revision, limit = MOST_CHANGES, compact = false }: { revision: string; limit?: number; compact?: boolean }) {
  const news = useChanges(revision);
  if (!news.length) return null;
  const more = news.length - limit;
  return <div className={`update-hint-news${compact ? " is-compact" : ""}`}>
    <span className="update-hint-news-title">What’s new</span>
    <ul>{news.slice(0, limit).map((change, i) => <li key={i}>{change}</li>)}</ul>
    {more > 0 && <span className="update-hint-news-more">{compact
      ? `And ${more} more — click to view.`
      : `And ${more} more in Settings › About once it’s installed.`}</span>}
  </div>;
}

function UpdateFooterNote({ local, others }: UpdateTargets) {
  const peersPreparing = others.computers.some(
    c => !c.ready && !c.restarting && !c.blocked && !c.unavailable && !c.error && c.preparingPercent != null,
  );
  if (local.restarting) {
    return <p className="update-panel-note">Installing the update and reopening right where you left off.</p>;
  }
  if (local.updating) {
    return <p className="update-panel-note">
      {local.release ? "Downloading" : "Preparing"} in the background — keep editing, then restart when ready.
    </p>;
  }
  if (local.canInstall && !local.error) {
    return <p className="update-panel-note">Restarting installs the update and brings you right back here.</p>;
  }
  if (peersPreparing) {
    return <p className="update-panel-note">Updates prepare in the background and reopen each computer when you install them.</p>;
  }
  return null;
}

export type UpdateTone = "ok" | "warn" | "busy" | "idle";

export interface UpdateHoverInfo {
  headline: string;
  badge?: string;
  versionFrom?: string;
  versionTo?: string;
  detail: string;
  bar?: number | "indeterminate";
  peers?: { name: string; status: string }[];
  revision?: string;
  footer: string;
}

/** The header and editor menu keep checking even with the popover or dialog closed. */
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
  let hover: UpdateHoverInfo | null = null;

  if (local.restarting) {
    tone = "busy";
    label = "Restarting…";
    menuValue = "Restarting…";
    ariaLabel = "Restarting Scarlet";
    title = "Restarting Scarlet to install update…";
    showSpinner = true;
    hover = {
      headline: "Restarting Scarlet",
      versionFrom: local.release && local.ready ? __SCARLET_VERSION__ : undefined,
      versionTo: local.release && local.ready ? local.ready : undefined,
      detail: "Installing the update and reopening right where you left off.",
      bar: "indeterminate",
      revision: local.ready ?? undefined,
      footer: "Click for update status",
    };
  } else if (error) {
    tone = "warn";
    label = "Update issue";
    menuValue = "Issue";
    ariaLabel = "Scarlet update issue";
    title = error;
    hover = {
      headline: "Update issue",
      detail: error,
      footer: "Click to see details",
    };
  } else if (available) {
    tone = "ok";
    label = readyTotal > 1 ? `Update Scarlet (${readyTotal})` : "Update Scarlet";
    menuValue = readyTotal > 1 ? `${readyTotal} ready` : singleReadyVersion ? `v${singleReadyVersion}` : "Ready";
    ariaLabel = readyTotal > 1 ? `Update Scarlet (${readyTotal})` : "Update Scarlet";
    const revision = local.ready ?? others.ready[0]?.ready ?? undefined;
    if (localReady && others.ready.length === 0) {
      title = local.release ? `Scarlet v${local.ready} is ready to install` : "Scarlet update is ready to install";
      hover = {
        headline: "Update ready",
        badge: local.release && local.ready ? `v${local.ready}` : "Ready",
        versionFrom: local.release && local.ready ? __SCARLET_VERSION__ : undefined,
        versionTo: local.release && local.ready ? local.ready : undefined,
        detail: "Restart to install. Scarlet will reopen right where you left off.",
        revision,
        footer: "Click to review and update",
      };
    } else if (publishedReady && others.ready.length === 0) {
      title = `Scarlet v${published!.version} is available to download`;
      hover = {
        headline: "Update available",
        badge: `v${published!.version}`,
        versionFrom: __SCARLET_VERSION__,
        versionTo: published!.version,
        detail: "Open the release page to download the new version.",
        footer: "Click to review and download",
      };
    } else if (!localReady && !publishedReady && others.ready.length === 1) {
      const peer = others.ready[0]!;
      title = peer.release ? `Scarlet v${peer.ready} is ready on ${peer.name}` : `Scarlet update is ready on ${peer.name}`;
      hover = {
        headline: `Update ready on ${peer.name}`,
        badge: peer.release ? `v${peer.ready}` : "Ready",
        versionFrom: peer.release && peer.version ? peer.version : undefined,
        versionTo: peer.release ? peer.ready : undefined,
        detail: local.updating ? `Ready on ${peer.name}. Updating this computer (${local.percent}%).` : "Ready to install on that computer.",
        bar: local.updating ? local.percent : undefined,
        revision,
        footer: "Click to review and update",
      };
    } else {
      const peers: { name: string; status: string }[] = [];
      if (localReady) peers.push({ name: "This computer", status: local.release && local.ready ? `v${local.ready}` : "Ready" });
      else if (publishedReady) peers.push({ name: "This computer", status: `v${published!.version}` });
      else if (local.updating) peers.push({ name: "This computer", status: `Preparing ${local.percent}%` });
      for (const peer of others.ready) {
        peers.push({ name: peer.name, status: peer.release ? `v${peer.ready}` : "Ready" });
      }
      if ((localReady || publishedReady) && others.ready.length === 1) {
        title = `Scarlet updates ready on this computer and ${others.ready[0]!.name}`;
      } else {
        title = `Scarlet updates ready on ${readyTotal} computers`;
      }
      hover = {
        headline: "Updates ready",
        badge: `${readyTotal} computers`,
        detail: local.updating ? `Ready on ${readyTotal} computers. Updating this computer (${local.percent}%).` : "Choose which computers to update.",
        bar: local.updating ? local.percent : undefined,
        peers,
        revision,
        footer: "Click to review and update",
      };
    }
    if (local.updating) title = `${title} · Updating here (${local.percent}%)`;
  } else if (peersRestarting) {
    tone = "busy";
    label = "Updating…";
    menuValue = "Updating…";
    ariaLabel = "Updating Scarlet";
    title = restartingPeers.length === 1 ? `Restarting Scarlet on ${restartingPeers[0]!.name}…` : "Updating Scarlet on your computers…";
    showSpinner = true;
    hover = {
      headline: restartingPeers.length === 1 ? `Restarting on ${restartingPeers[0]!.name}` : "Updating your computers",
      detail: restartingPeers.length === 1
        ? "Installing its verified update and reopening Scarlet."
        : "Installing updates and reopening Scarlet on your computers.",
      bar: "indeterminate",
      footer: "Click for update status",
    };
  } else if (local.updating || preparingPeers.length > 0) {
    tone = "busy";
    label = progress != null ? `Updating ${progress}%` : "Updating…";
    menuValue = label;
    ariaLabel = "Updating Scarlet";
    if (local.updating) {
      title = local.release ? `Downloading Scarlet v${local.updating.revision} · ${local.percent}%` : `Preparing Scarlet update · ${local.percent}%`;
      hover = {
        headline: local.release ? "Downloading Scarlet" : "Preparing Scarlet update",
        badge: `${local.percent}%`,
        versionFrom: local.release ? __SCARLET_VERSION__ : undefined,
        versionTo: local.release ? local.updating.revision : undefined,
        detail: "Running in the background. Keep editing — you can restart when it’s ready.",
        bar: local.percent,
        revision: local.updating.revision,
        footer: "Click for update status",
      };
    } else if (preparingPeers.length === 1) {
      const peer = preparingPeers[0]!;
      title = `Preparing Scarlet update on ${peer.name} · ${peer.preparingPercent}%`;
      hover = {
        headline: `Preparing on ${peer.name}`,
        badge: `${peer.preparingPercent}%`,
        detail: "Preparing in the background. You can update it once ready.",
        bar: peer.preparingPercent!,
        footer: "Click for update status",
      };
    } else {
      title = `Preparing Scarlet updates on ${preparingPeers.length} computers`;
      showSpinner = true;
      hover = {
        headline: `Preparing on ${preparingPeers.length} computers`,
        detail: "Updates are preparing in the background.",
        bar: "indeterminate",
        peers: preparingPeers.map(peer => ({ name: peer.name, status: `${peer.preparingPercent}%` })),
        footer: "Click for update status",
      };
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
    hover,
    refresh: others.visible ? others.refresh : undefined,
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

/** Positions a portaled update hover card or popover directly below its header indicator, clamped inside the viewport. */
function useAnchorPosition(
  open: boolean,
  anchorRef: RefObject<HTMLElement | null>,
  panelRef: RefObject<HTMLElement | null>,
  lastBoxRef: RefObject<DOMRect | null>,
  gap = 8,
  onModalBlocked?: () => void,
) {
  useLayoutEffect(() => {
    if (!open) return;
    let frame = 0;
    const place = () => {
      if (onModalBlocked && document.querySelector("dialog[open]:not(.is-non-modal)")) {
        onModalBlocked();
        return;
      }
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      const liveBox = anchor?.isConnected ? anchor.getBoundingClientRect() : null;
      if (liveBox && (liveBox.width > 0 || liveBox.height > 0)) lastBoxRef.current = liveBox;
      const box = liveBox ?? lastBoxRef.current;
      if (!box || !panel) return;
      const inset = 8;
      const width = panel.offsetWidth;
      const height = panel.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const roomBelow = vh - box.bottom - gap - inset;
      const roomAbove = box.top - gap - inset;
      const flip = height > roomBelow && roomAbove > roomBelow;
      const rawTop = flip ? box.top - gap - height : box.bottom + gap;
      const maxTop = Math.max(inset, vh - height - inset);
      const top = Math.max(inset, Math.min(rawTop, maxTop));
      const maxLeft = Math.max(inset, vw - width - inset);
      const left = Math.max(inset, Math.min(box.right - width, maxLeft));
      panel.style.top = `${top}px`;
      panel.style.left = `${left}px`;
      frame = requestAnimationFrame(place);
    };
    place();
    return () => cancelAnimationFrame(frame);
  }, [open, anchorRef, panelRef, lastBoxRef, gap, onModalBlocked]);
}

function UpdateHoverCard({ id, tone, info, anchorRef, lastBoxRef, onBlocked }: {
  id: string;
  tone: UpdateTone;
  info: UpdateHoverInfo;
  anchorRef: RefObject<HTMLElement | null>;
  lastBoxRef: RefObject<DOMRect | null>;
  onBlocked: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useAnchorPosition(true, anchorRef, panelRef, lastBoxRef, 8, onBlocked);
  const determinate = typeof info.bar === "number" ? Math.max(0, Math.min(100, info.bar)) : undefined;
  return createPortal(
    <div ref={panelRef} id={id} role="tooltip" className={`update-hover-card is-${tone}`}>
      <div className="update-hover-head">
        <span className="update-hover-title">
          {tone === "ok" && <span className="update-hover-dot is-ok" aria-hidden="true" />}
          {tone === "warn" && <span className="update-hover-dot is-warn" aria-hidden="true" />}
          <span>{info.headline}</span>
        </span>
        {info.badge && <span className={`update-hover-badge${tone === "ok" ? " is-ok" : ""}`}>{info.badge}</span>}
      </div>
      {info.bar != null && (
        <div className={`update-hover-bar${info.bar === "indeterminate" ? " is-indeterminate" : ""}`} aria-hidden="true">
          <span style={determinate != null ? { width: `${determinate > 0 ? Math.max(2, determinate) : 0}%` } : undefined} />
        </div>
      )}
      {info.versionFrom && info.versionTo && (
        <div className="update-hover-version">
          <span>v{info.versionFrom}</span>
          <span className="update-hover-arrow" aria-hidden="true">→</span>
          <span className={tone === "ok" ? "is-ok" : "is-next"}>v{info.versionTo}</span>
        </div>
      )}
      <p className="update-hover-detail">{info.detail}</p>
      {info.peers && info.peers.length > 0 && (
        <ul className="update-hover-peers">
          {info.peers.map((peer, i) => (
            <li key={i}>
              <span>{peer.name}</span>
              <span>{peer.status}</span>
            </li>
          ))}
        </ul>
      )}
      {info.revision && <UpdateNews revision={info.revision} limit={MOST_HOVER_CHANGES} compact />}
      <div className="update-hover-foot">{info.footer}</div>
    </div>,
    document.body,
  );
}

function UpdatePopover({ id, anchorRef, lastBoxRef, onClose }: {
  id: string;
  anchorRef: RefObject<HTMLButtonElement | null>;
  lastBoxRef: RefObject<DOMRect | null>;
  onClose: () => void;
}) {
  const local = useAppUpdate();
  const others = useOtherComputersUpdate();
  const check = useLocalUpdateCheck(local);
  const revision = local.updating?.revision ?? local.ready ?? others.ready[0]?.ready;
  const headingId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => local.clearRefusal, [local.clearRefusal]);
  useAnchorPosition(true, anchorRef, panelRef, lastBoxRef, 8);

  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const inside = (target: Node | null) =>
      !!target && (anchorRef.current?.contains(target) || panelRef.current?.contains(target));
    const onOutside = (event: Event) => {
      if (event.type === "focusin" && (event.target === document.body || event.target === document.documentElement)) return;
      if (!inside(event.target as Node | null)) closeRef.current();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
      anchorRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("focusin", onOutside);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("focusin", onOutside);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [anchorRef]);

  const note = <UpdateFooterNote local={local} others={others} />;
  return createPortal(
    <div
      ref={panelRef}
      id={id}
      role="dialog"
      aria-labelledby={headingId}
      tabIndex={-1}
      data-escape-owner=""
      data-shortcut-overlay=""
      className="update-popover card shadow-2xl"
    >
      <div className="update-popover-head">
        <h2 id={headingId} className="update-popover-title">Scarlet updates</h2>
        <div className="update-popover-head-actions">
          <UpdateActions local={local} others={others} check={check} />
          <button type="button" data-close="" className="btn-icon update-popover-close" aria-label="Close" title="Close (Esc)" onClick={onClose}>
            <Icon name="x" size={13} />
          </button>
        </div>
      </div>
      <div className="update-popover-body">
        <ComputerUpdates local={local} others={others} check={check} showHeading={false} />
        {revision && <UpdateNews revision={revision} />}
      </div>
      {note}
    </div>,
    document.body,
  );
}

export function UpdateShortcut({ updates, onClick }: { updates: ReturnType<typeof useUpdateMenu>; onClick?: () => void }) {
  const [open, setOpen] = useState(false);
  const [hovering, setHovering] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const lastBoxRef = useRef<DOMRect | null>(null);
  const suppressFocusHover = useRef(false);
  const popoverId = useId();
  const hoverId = useId();

  useEffect(() => {
    if (!updates.visible) setHovering(false);
  }, [updates.visible]);

  const closePopover = useCallback(() => {
    suppressFocusHover.current = true;
    setOpen(false);
  }, []);
  const hideHover = useCallback(() => setHovering(false), []);

  if (!updates.visible && !open) return null;
  const { tone, label, ariaLabel, title, progress, showSpinner, hover } = updates;
  const toneClass = tone === "ok" ? " is-ready" : tone === "warn" ? " is-warn" : " is-busy";
  const showHover = hovering && !open && updates.visible && !!hover;
  const busyPercent = tone === "busy" && !showSpinner && progress != null;

  function handleClick() {
    setHovering(false);
    if (onClick) {
      onClick();
      return;
    }
    if (!open) void updates.refresh?.();
    setOpen(prev => !prev);
  }

  return <>
    {updates.visible && (
      <button
        ref={triggerRef}
        type="button"
        className={`update-trigger${toneClass}`}
        data-tauri-drag-region="false"
        aria-haspopup="dialog"
        aria-expanded={onClick ? undefined : open}
        aria-controls={open ? popoverId : undefined}
        aria-describedby={showHover ? hoverId : undefined}
        aria-label={ariaLabel}
        aria-description={title !== ariaLabel ? title : undefined}
        onPointerEnter={e => {
          if (e.pointerType === "touch") return;
          suppressFocusHover.current = false;
          setHovering(true);
        }}
        onPointerLeave={() => {
          if (!(triggerRef.current && keyboardFocused(triggerRef.current))) setHovering(false);
        }}
        onFocus={e => {
          if (suppressFocusHover.current) {
            suppressFocusHover.current = false;
            return;
          }
          if (keyboardFocused(e.currentTarget)) setHovering(true);
        }}
        onBlur={() => {
          suppressFocusHover.current = false;
          setHovering(false);
        }}
        onClick={handleClick}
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
      </button>
    )}
    {showHover && hover && (
      <UpdateHoverCard
        id={hoverId}
        tone={tone}
        info={hover}
        anchorRef={triggerRef}
        lastBoxRef={lastBoxRef}
        onBlocked={hideHover}
      />
    )}
    {open && !onClick && (
      <UpdatePopover
        id={popoverId}
        anchorRef={triggerRef}
        lastBoxRef={lastBoxRef}
        onClose={closePopover}
      />
    )}
  </>;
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
    <UpdateFooterNote local={local} others={others} />
  </Modal>;
}

/** Outside the editor the header owns the update indicator and popover. Opening it only reads update status. */
export function UpdateButton({ hidden = false }: { hidden?: boolean }) {
  const updates = useUpdateMenu();
  if (hidden) return null;
  return <UpdateShortcut updates={updates} />;
}
