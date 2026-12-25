import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { Dropdown, MENU_ITEM_CLASS, MenuItem, useDropdownSurface } from "./Dropdown";
import { updateAll } from "./ComputerUpdates";
import { useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import { useLocalComputer } from "../../lib/linkedDevices";
import { ComputerIcon } from "../ui/ComputerIcon";
import { useNavigate } from "react-router-dom";
import { Icon } from "../ui/primitives";
import { useAppUpdate } from "../../lib/appUpdate";
import { canUpdate, useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { pendingUpdateRevision, useUpdateChanges } from "../../lib/updateChanges";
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
  // An update ready here goes before another computer's problem, which the menu still says.
  } else if (error && (local.error || !(localReady || publishedReady))) {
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

  // A ready update or a problem on one computer can accompany a download on another.
  if (progress != null && (available || error || peersRestarting || local.restarting)) {
    const where = local.updating ? "here" : `on ${preparingPeers[0]!.name}`;
    title = `${title} · Updating ${where} (${progress}%)`;
  }

  return {
    local, others, publishedReady, preparingPeers, peersRestarting,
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

type Updates = ReturnType<typeof useUpdateMenu>;

const updateLink = "-mr-1.5 min-h-7 shrink-0 rounded px-1.5 text-[12px] font-medium text-ok disabled:text-dim";

function ComputerUpdateItem({ device, name, version, restarting, disabled, onClick }: {
  device: ReturnType<typeof useLocalComputer>;
  name?: string;
  version?: string | null;
  restarting: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return <div role="presentation" className="flex items-center gap-2.5 px-2.5 py-2 text-[12.5px] text-fg [&>.computer-icon]:me-0!">
    <ComputerIcon device={device} />
    <div className="min-w-0 flex-1 leading-snug">
      <div className="truncate" title={name}>{name ?? "This computer"}</div>
      {version && <div className="text-[11px] text-muted tabular-nums">v{version}</div>}
    </div>
    <button type="button" role="menuitem" className={updateLink}
      aria-label={`${restarting ? "Restarting Scarlet on" : "Update"} ${name ?? "this computer"}`}
      disabled={disabled} onClick={onClick}>
      {restarting ? "Restarting…" : "Update"}
    </button>
  </div>;
}

function DownloadItem({ device, name, percent }: {
  device: ReturnType<typeof useLocalComputer>;
  name: string;
  percent: number;
}) {
  const value = Math.max(0, Math.min(100, percent));
  return <div role="presentation" className="flex items-center gap-2.5 px-2.5 py-2 text-[12.5px] text-fg [&>.computer-icon]:me-0!">
    <ComputerIcon device={device} />
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-2">
        <span className="truncate">{name}</span>
        <span className="ml-auto text-muted tabular-nums">{value}%</span>
      </div>
      <div className="computer-update-progress" role="progressbar" aria-label={name}
        aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: `${value}%` }} />
      </div>
    </div>
  </div>;
}

type FlyoutSide = "right" | "left" | "below" | "above";

const FLYOUT_INSET = 8;
const FLYOUT_GAP = 6;
const FLYOUT_WIDTH = 356;
const FLYOUT_MIN_SIDE_WIDTH = 240;
const FLYOUT_LEAVE_MS = 180;

function UpdateWhatsNew({ changes, date, hasOtherComputers }: {
  changes: string[];
  date: string | null;
  hasOtherComputers: boolean;
}) {
  const dropdown = useDropdownSurface();
  const flyoutId = useId();
  const [mode, setMode] = useState<"closed" | "hover" | "pinned">("closed");
  const [side, setSide] = useState<FlyoutSide>("right");
  const [scrollState, setScrollState] = useState({ top: false, bottom: false, overflow: false });
  const open = mode !== "closed";
  const buttonRef = useRef<HTMLButtonElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(closeTimer.current), []);

  useEffect(() => {
    if (!open || !dropdown) return;
    return dropdown.register(flyoutRef.current);
  }, [open, dropdown]);

  useEffect(() => {
    if (mode !== "pinned") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setMode("closed");
      buttonRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode]);

  const updateScroll = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const overflow = list.scrollHeight > list.clientHeight + 2;
    const top = list.scrollTop > 2;
    const bottom = overflow && list.scrollTop + list.clientHeight < list.scrollHeight - 2;
    setScrollState(prev => (prev.top === top && prev.bottom === bottom && prev.overflow === overflow) ? prev : { top, bottom, overflow });
  }, []);

  const position = useCallback(() => {
    const menu = dropdown?.menuRef.current;
    if (!menu) return;
    const mr = menu.getBoundingClientRect();
    if (mr.width === 0 && mr.height === 0) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const roomRight = vw - mr.right - FLYOUT_GAP - FLYOUT_INSET;
    const roomLeft = mr.left - FLYOUT_GAP - FLYOUT_INSET;
    const flyout = flyoutRef.current;
    let nextSide: FlyoutSide;
    let width: number;
    let left: number;
    let top: number;
    let maxHeight: number;
    if (Math.max(roomRight, roomLeft) >= FLYOUT_MIN_SIDE_WIDTH) {
      nextSide = roomRight >= roomLeft ? "right" : "left";
      width = Math.min(FLYOUT_WIDTH, nextSide === "right" ? roomRight : roomLeft);
      left = nextSide === "right" ? mr.right + FLYOUT_GAP : mr.left - FLYOUT_GAP - width;
      maxHeight = Math.max(160, Math.min(Math.max(300, mr.height + 24), vh - 2 * FLYOUT_INSET));
      if (flyout) {
        flyout.style.width = `${width}px`;
        flyout.style.maxHeight = `${maxHeight}px`;
      }
      const height = Math.min(flyout?.offsetHeight || maxHeight, maxHeight);
      top = Math.max(FLYOUT_INSET, Math.min(mr.top, vh - height - FLYOUT_INSET));
    } else {
      const roomBelow = vh - mr.bottom - FLYOUT_GAP - FLYOUT_INSET;
      const roomAbove = mr.top - FLYOUT_GAP - FLYOUT_INSET;
      nextSide = roomBelow >= roomAbove ? "below" : "above";
      width = Math.max(0, Math.min(FLYOUT_WIDTH, vw - 2 * FLYOUT_INSET));
      left = Math.max(FLYOUT_INSET, Math.min(mr.right - width, vw - width - FLYOUT_INSET));
      maxHeight = Math.max(140, Math.min(300, nextSide === "below" ? roomBelow : roomAbove));
      if (flyout) {
        flyout.style.width = `${width}px`;
        flyout.style.maxHeight = `${maxHeight}px`;
      }
      const height = Math.min(flyout?.offsetHeight || maxHeight, maxHeight);
      top = nextSide === "below" ? mr.bottom + FLYOUT_GAP : Math.max(FLYOUT_INSET, mr.top - FLYOUT_GAP - height);
    }
    setSide(prev => prev === nextSide ? prev : nextSide);
    if (flyout) {
      flyout.style.left = `${left}px`;
      flyout.style.top = `${top}px`;
    }
    updateScroll();
  }, [dropdown, updateScroll]);

  useLayoutEffect(() => {
    position();
    const unsub = dropdown?.onPosition(position);
    window.addEventListener("resize", position);
    const menu = dropdown?.menuRef.current;
    const observer = menu && typeof ResizeObserver !== "undefined" ? new ResizeObserver(position) : null;
    if (menu) observer?.observe(menu);
    return () => {
      unsub?.();
      window.removeEventListener("resize", position);
      observer?.disconnect();
    };
  }, [dropdown, position, open, changes.length]);

  const enterHover = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    clearTimeout(closeTimer.current);
    setMode(current => current === "closed" ? "hover" : current);
  };
  const leaveHover = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      setMode(current => current === "hover" ? "closed" : current);
    }, FLYOUT_LEAVE_MS);
  };

  const openKey = side === "left" ? "ArrowLeft" : side === "right" ? "ArrowRight" : null;
  const closeKey = side === "left" ? "ArrowRight" : side === "right" ? "ArrowLeft" : null;
  const countLabel = `${changes.length} ${changes.length === 1 ? "change" : "changes"} since this build`;
  const footerHint = scrollState.overflow ? (scrollState.bottom ? "Scroll for all" : "All shown") : null;

  const flyout = open && createPortal(
    <div
      ref={flyoutRef}
      id={flyoutId}
      role="region"
      aria-label="In this update"
      data-side={side}
      data-escape-owner={mode === "pinned" ? "" : undefined}
      className="update-flyout"
      onPointerEnter={enterHover}
      onPointerLeave={leaveHover}
      onMouseDown={() => {
        clearTimeout(closeTimer.current);
        setMode("pinned");
        dropdown?.pin();
      }}
      onKeyDown={e => {
        if (closeKey && e.key === closeKey) {
          e.preventDefault();
          e.stopPropagation();
          setMode("closed");
          buttonRef.current?.focus();
        }
      }}
    >
      <div className="update-flyout-head">
        <span className="update-flyout-title">In this update</span>
        {date && <span className="update-flyout-date">{date}</span>}
      </div>
      <div
        className="update-flyout-scroll-wrap"
        data-fade-top={scrollState.top ? "true" : undefined}
        data-fade-bottom={scrollState.bottom ? "true" : undefined}
      >
        <div ref={listRef} tabIndex={0} className="update-flyout-scroll" onScroll={updateScroll}>
          <ul className="update-flyout-list">
            {changes.map((change, index) => <li key={`${index}:${change}`}>{change}</li>)}
          </ul>
        </div>
      </div>
      <div className="update-flyout-foot">
        <span>{hasOtherComputers ? "Compared to this computer" : countLabel}</span>
        {footerHint && <span>{footerHint}</span>}
      </div>
    </div>,
    document.body,
  );

  return <>
    <div role="presentation" className="my-1 border-t border-seam" />
    <button
      ref={buttonRef}
      type="button"
      role="menuitem"
      aria-expanded={open}
      aria-controls={flyoutId}
      data-side={side}
      data-open={open ? "true" : undefined}
      className={`${MENU_ITEM_CLASS} text-fg update-whats-new-row`}
      onPointerEnter={enterHover}
      onPointerLeave={leaveHover}
      onClick={() => {
        clearTimeout(closeTimer.current);
        if (mode === "pinned") {
          setMode("closed");
        } else {
          setMode("pinned");
          dropdown?.pin();
        }
      }}
      onKeyDown={e => {
        if (openKey && e.key === openKey) {
          e.preventDefault();
          e.stopPropagation();
          clearTimeout(closeTimer.current);
          setMode("pinned");
          dropdown?.pin();
          requestAnimationFrame(() => listRef.current?.focus());
        } else if (open && closeKey && e.key === closeKey) {
          e.preventDefault();
          e.stopPropagation();
          setMode("closed");
        }
      }}
    >
      {side === "left"
        ? <span className="update-whats-new-chevron" aria-hidden="true"><Icon name="chevron" size={11} /></span>
        : <span className="update-whats-new-icon" aria-hidden="true"><Icon name="file" size={14} /></span>}
      <span className="min-w-0 flex-1 truncate">What’s new</span>
      <span className="update-whats-new-count">{changes.length}</span>
      {side !== "left" && <span className="update-whats-new-chevron" aria-hidden="true"><Icon name="chevron" size={11} /></span>}
    </button>
    {flyout}
  </>;
}

function UpdateOptions({ updates, close }: { updates: Updates; close: () => void }) {
  const { local, others, publishedReady, error } = updates;
  const here = useLocalComputer();
  const check = useLocalUpdateCheck(local);
  const busy = local.restarting || others.asking || others.checking;
  const hasReady = local.canInstall || others.ready.length > 0;
  const hasOtherComputers = others.computers.some(peer => updates.preparingPeers.includes(peer) || canUpdate(peer));
  const revision = pendingUpdateRevision(local, others);
  const { changes, date } = useUpdateChanges(revision);
  useEffect(() => { void others.refresh(); return local.clearRefusal; }, [others.refresh, local.clearRefusal]);

  return <>
    {local.updating && <DownloadItem device={here} name="This computer" percent={local.percent} />}
    {(local.canInstall || local.restarting) && <ComputerUpdateItem device={here}
      restarting={local.restarting}
      version={local.release ? local.ready : null} disabled={busy} onClick={() => void local.install()} />}
    {publishedReady && check.published && <MenuItem onClick={check.download}>
      <Icon name="update" />Download <span className="ml-auto text-muted tabular-nums">v{check.published.version}</span>
    </MenuItem>}
    {others.computers.map(peer => updates.preparingPeers.includes(peer)
      ? <DownloadItem key={peer.id} device={peer} name={peer.name} percent={peer.preparingPercent!} />
      : canUpdate(peer) && <ComputerUpdateItem key={peer.id} device={peer}
      name={peer.name} restarting={others.pending.includes(peer.id)}
      version={peer.release ? peer.ready : null} disabled={busy} onClick={() => void others.requestOne(peer)} />)}
    {!error && hasReady &&
      <div className="px-2.5 py-1 text-[11px] text-muted">Scarlet restarts after each update.</div>}
    {(error || check.failed) && <div role="alert" className="px-2.5 py-1 text-xs text-warn break-words">
      {error || (typeof check.status === "string" && check.status)}
    </div>}
    {changes.length > 0 && <UpdateWhatsNew changes={changes} date={date} hasOtherComputers={hasOtherComputers} />}
    <div role="separator" className="my-1 border-t border-line" />
    <div role="presentation" className="flex items-center gap-2.5 pr-2.5">
      <MenuItem to="/settings#updates" onClick={close}><Icon name="settings" />Update details</MenuItem>
      {hasReady && <button type="button" role="menuitem" className={updateLink} disabled={busy}
        onClick={() => void updateAll(updates)}>Update all</button>}
    </div>
  </>;
}

export function UpdateShortcut({ updates, workspace = false }: {
  updates: ReturnType<typeof useUpdateMenu>;
  workspace?: boolean;
}) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const { tone, label, ariaLabel, title, progress, showSpinner } = updates;
  const downloading = !!updates.local.updating || updates.preparingPeers.length > 0;
  const showMenu = downloading || tone === "ok" || (open && (tone === "warn" || updates.local.restarting || updates.others.asking || updates.peersRestarting));
  if (!updates.visible || (workspace && !showMenu)) return null;
  const toneClass = tone === "ok" ? "is-ready" : tone === "warn" ? "is-warn" : "is-busy";
  if (showMenu) return <Dropdown floating align="right" width={262} label="Update Scarlet"
    description={title} previewOnHover triggerClass={`update-trigger ${toneClass}`} onOpenChange={setOpen}
    button={<>
      {progress != null ? <UpdateProgressRing percent={progress} />
        : downloading ? <span className="update-trigger-spinner" aria-hidden="true" />
        : <Icon name="update" size={14} />}
      {!workspace && <>
        <span className="update-trigger-text">
          <span className="update-trigger-label">Update Scarlet</span>
          {progress != null && <> <span className="update-trigger-pct">{progress}%</span></>}
        </span>
        <Icon name="down" size={11} />
      </>}
    </>}>
    {close => <UpdateOptions updates={updates} close={close} />}
  </Dropdown>;

  return <button type="button" className={`update-trigger ${toneClass}`} data-tauri-drag-region="false"
    aria-label={ariaLabel} aria-description={title} onClick={() => void navigate("/settings#updates")}>
    {showSpinner ? <span className="update-trigger-spinner" aria-hidden="true" /> : <Icon name="update" size={14} />}
    <span className="update-trigger-text">{label}</span>
  </button>;
}

export function UpdateButton() {
  return <UpdateShortcut updates={useUpdateMenu()} />;
}
