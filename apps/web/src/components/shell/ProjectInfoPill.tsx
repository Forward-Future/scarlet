import { useEffect, useRef, useState } from "react";
import { usePopupState } from "../../lib/pageVisibility";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { formatComputerProvidersLine, inspectSelectedModels, type DeviceIdentity, type LinkedDevicesView } from "@scarlet/shared";
import type { MediaAsset, ProjectSettings } from "@scarlet/timeline";
import { activeDevice } from "../../lib/client";
import { peerStatus, rememberedDevice } from "../../lib/deviceScope";
import { fmtBytes, plural } from "../../lib/format";
import { describeLibrarySync, type SyncDisplay } from "../../lib/librarySync";
import { useDeviceList } from "../../lib/linkedDevices";
import { lastStorageScan } from "../../lib/storage";
import { useHostsStore } from "../../stores/hosts";
import { useProjectStore } from "../../stores/project";
import { useStyleGuidesStore } from "../../stores/styleGuides";
import { useUiStore } from "../../stores/ui";
import { Icon } from "../ui/primitives";
import { ComputerIcon } from "../ui/ComputerIcon";
import { SyncStatusView } from "../ui/SyncStatus";

type DotTone = "ok" | "bad" | "dim";
type WsStatus = "connecting" | "open" | "closed";

export interface ComputerDisplay {
  device?: DeviceIdentity;
  showBadge: boolean;
  tone: DotTone;
  detail?: "This computer" | "Offline" | "Reconnecting…";
}

/**
 * Resolve which computer hosts the open project for the quiet top-bar pill and its dropdown.
 * Single-computer editors keep the top bar free of device chrome while the dropdown still says
 * where the project lives.
 */
export function describeProjectComputer(args: {
  activeDevice: string;
  devices: LinkedDevicesView | null;
  wsStatus: WsStatus;
}): ComputerDisplay {
  const { activeDevice: remoteId, devices, wsStatus } = args;
  if (remoteId) {
    const peer = devices?.peers.find(p => p.id === remoteId);
    const reconnecting = peer?.status === "reconnecting" || (!peer && wsStatus === "connecting");
    const online = peer ? peerStatus(peer) === "online" : wsStatus === "open";
    return {
      device: peer ?? rememberedDevice(remoteId), showBadge: true,
      tone: online ? "ok" : reconnecting ? "dim" : "bad",
      detail: online ? undefined : reconnecting ? "Reconnecting…" : "Offline",
    };
  }
  const hasPeers = (devices?.peers.length ?? 0) > 0;
  return {
    device: devices?.device, showBadge: hasPeers,
    tone: hasPeers && devices?.state === "on" ? "ok" : "dim", detail: hasPeers ? "This computer" : undefined,
  };
}

function formatSummary(settings: ProjectSettings): string {
  const shortSide = Math.min(settings.width, settings.height);
  const res = settings.aspect === "custom"
    ? `${settings.width}×${settings.height}`
    : shortSide === 4320
      ? "8K"
      : shortSide === 2160
        ? "4K"
        : `${shortSide}p`;
  const fps = `${Number(settings.fps.toFixed(3))} fps`;
  return `${res} · ${fps}`;
}

function mediaSummary(projectId: string, media: readonly MediaAsset[], isRemote: boolean): string {
  const files = media.filter(m => m.kind !== "graphic");
  if (files.length === 0) return "No files";
  const count = plural(files.length, "file");
  const allSized = files.every(m => typeof m.fingerprintStamp?.size === "number" && m.fingerprintStamp.size > 0);
  const bytes = allSized
    ? files.reduce((sum, m) => sum + (m.fingerprintStamp?.size ?? 0), 0)
    : (!isRemote ? lastStorageScan()?.projects.find(p => p.id === projectId)?.bytes ?? 0 : 0);
  return bytes > 0 ? `${count} · ${fmtBytes(bytes)}` : count;
}

function RouterStyleButton({ path, label, sync, onClose }: { path: string; label: string; sync: SyncDisplay | null; onClose(): void }) {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      className="project-info-style-btn"
      title={sync?.title ?? `Open ${label}`}
      onClick={() => {
        onClose();
        navigate(path);
      }}
    >
      <span className="project-info-style">{label}</span>
      {sync && <SyncStatusView display={sync} />}
    </button>
  );
}

function StyleRowValue({ path, label, sync, onClose }: { path?: string; label: string; sync: SyncDisplay | null; onClose(): void }) {
  const inRouter = useInRouterContext();
  if (path && inRouter) return <RouterStyleButton path={path} label={label} sync={sync} onClose={onClose} />;
  if (path) {
    return (
      <button type="button" className="project-info-style-btn" title={sync?.title ?? `Open ${label}`} onClick={onClose}>
        <span className="project-info-style">{label}</span>
        {sync && <SyncStatusView display={sync} />}
      </button>
    );
  }
  return <span className={label.startsWith("@") ? "project-info-style" : undefined} title={label}>{label}</span>;
}

/**
 * Quiet centered project title over the video player (Option 1 + Clean list dropdown):
 * shows the project name (and computer badge when linked computers are active), and opens
 * a flat Scarlet menu with where the project lives, format, media, style, and Project settings.
 */
export function ProjectInfoPill({ compact = false }: { compact?: boolean }) {
  const project = useProjectStore(s => s.current?.project);
  const media = useProjectStore(s => s.current?.media);
  const styleGuides = useStyleGuidesStore(s => s.styleGuides);
  const wsStatus = useUiStore(s => s.wsStatus);
  const hosts = useHostsStore(s => s.hosts);
  const modelSettings = useHostsStore(s => s.modelSettings);
  const { view: devices } = useDeviceList();

  const [open, setOpen] = usePopupState(false);
  const [titleTruncated, setTitleTruncated] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const nameRef = useRef<HTMLSpanElement>(null);

  const isTitleTruncated = () => {
    const el = nameRef.current;
    return !!el && el.scrollWidth > el.clientWidth + 1;
  };

  useEffect(() => {
    if (!open) {
      setTitleTruncated(false);
      return;
    }
    const measureTitle = () => setTitleTruncated(isTitleTruncated());
    measureTitle();
    const onDown = (e: MouseEvent) => {
      if (!anchorRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", measureTitle);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", measureTitle);
    };
  }, [open, project?.name]);

  if (!project) return null;

  const computer = describeProjectComputer({ activeDevice, devices, wsStatus });
  const badge = computer.showBadge && computer.device;
  const showOfflineDot = computer.tone === "bad";
  const computerName = computer.device?.name ?? "This computer";
  const computerTitle = computer.detail ? `${computerName} · ${computer.detail}` : computerName;

  const modelReport = inspectSelectedModels({
    hosts,
    main: project.chatModel,
    settings: modelSettings,
    computerName: activeDevice ? computerName : undefined,
  });
  const providerLine = modelReport.hasScannedOnlineHost ? formatComputerProvidersLine(modelReport.providers) : null;
  const signedOutText = providerLine?.signedOutText;
  const selectedSignedOut = [
    modelReport.mainIssue,
    ...modelReport.activeHelperIssues.filter(i => i.explicit),
    ...modelReport.explicitHelperIssues.filter(i => i.role === "task" || i.role === "imageGeneration"),
  ].some(i => i?.reason === "signed_out" || i?.reason === "invalid_key");
  const noneSignedIn = modelReport.hasScannedOnlineHost && modelReport.signedInProviders.length === 0 && modelReport.signedOutProviders.length > 0;
  const providersNeedAttention = Boolean(signedOutText && (noneSignedIn || selectedSignedOut));
  const remoteSignedOut = activeDevice && computer.tone === "ok" ? signedOutText : undefined;
  const remoteWarning = providersNeedAttention ? remoteSignedOut : undefined;
  const providerWarnTip = remoteWarning ? `${remoteWarning} on ${computerName}` : undefined;

  const format = formatSummary(project.settings);
  const mediaText = mediaSummary(project.id, media ?? [], !!activeDevice);
  const defaultStyle = styleGuides.find(g => g.isDefault);
  const libraryStyle = !project.styleGuide ? defaultStyle : undefined;
  const styleLabel = project.styleGuide?.name ?? (defaultStyle ? `@${defaultStyle.name}` : undefined);
  const styleSync = libraryStyle ? describeLibrarySync({
    devices,
    kinds: ["style"],
    itemId: libraryStyle.id,
    peerId: activeDevice || undefined,
    remoteHost: !!activeDevice,
    clickHint: "click to open",
  }) : null;
  const stylePath = libraryStyle ? `/settings/styles/${libraryStyle.id}` : undefined;
  const triggerLabel = badge
    ? `Project: ${project.name}, on ${badge.name}`
    : `Project: ${project.name}`;

  return (
    <div ref={anchorRef} className="project-info" data-tauri-drag-region="false">
      <button
        ref={triggerRef}
        type="button"
        className="project-info-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={triggerLabel}
        onClick={() => {
          setOpen(v => {
            const next = !v;
            setTitleTruncated(next && isTitleTruncated());
            return next;
          });
        }}
      >
        {!compact && <span ref={nameRef} className="project-info-name">{project.name}</span>}
        {compact && !badge && <Icon name="film" size={15} />}
        {badge && (
          <>
            {!compact && <span className="project-info-sep" aria-hidden>·</span>}
            <span className="project-info-device" title={providerWarnTip}>
              <span className="project-info-device-name"><ComputerIcon device={badge} size={12} />{badge.name}</span>
              {showOfflineDot && <span className="project-info-dot is-bad" aria-hidden />}
              {remoteWarning && <span className="project-info-dot is-warn" aria-hidden />}
            </span>
          </>
        )}
        <span className={`project-info-chev${open ? " is-open" : ""}`}>
          <Icon name="down" size={11} />
        </span>
      </button>

      {open && (
        <div className="project-info-menu" role="menu" aria-label="Project info">
          {(compact || titleTruncated) && (
            <>
              <div className="project-info-menu-head">
                <div className="project-info-menu-title" title={project.name}>{project.name}</div>
              </div>
              <div role="separator" className="project-info-menu-sep" />
            </>
          )}

          <dl className="project-info-kv">
            <div className="project-info-kv-row is-device">
              <dt>Computer</dt>
              <dd className="project-info-menu-device" title={computerTitle}>
                <span className="project-info-menu-device-name">
                  {computer.device && <ComputerIcon device={computer.device} size={13} />}{computerName}
                </span>
                {computer.detail ? (
                  <>
                    <span className="project-info-menu-device-sep" aria-hidden>·</span>
                    <span className="project-info-menu-device-detail">
                      {showOfflineDot && <span className="project-info-dot is-bad" aria-hidden />}
                      {computer.detail}
                    </span>
                  </>
                ) : showOfflineDot ? (
                  <span className="project-info-dot is-bad" aria-hidden />
                ) : null}
              </dd>
            </div>
            {remoteSignedOut && (
              <div className="project-info-kv-row" data-project-info-providers>
                <dt>Providers</dt>
                <dd><span className={`${providersNeedAttention ? "text-warn" : "text-muted"} whitespace-normal`}>{remoteSignedOut}</span></dd>
              </div>
            )}
            {!activeDevice && signedOutText && (
              <div className="project-info-kv-row is-style-link" data-project-info-providers>
                <dt>Providers</dt>
                <dd>
                  <button
                    type="button"
                    className="project-info-providers-btn"
                    title={`View providers on ${computerName}`}
                    onClick={() => {
                      setOpen(false);
                      useUiStore.getState().setAgentSetupOpen(true);
                    }}
                  >
                    {providerLine?.signedInText && <span>{providerLine.signedInText}</span>}
                    <span className={providersNeedAttention ? "text-warn" : "text-muted"}>{signedOutText}</span>
                  </button>
                </dd>
              </div>
            )}
            <div className="project-info-kv-row">
              <dt>Format</dt>
              <dd className="tnum">{format}</dd>
            </div>
            <div className="project-info-kv-row">
              <dt>Media</dt>
              <dd className="tnum">{mediaText}</dd>
            </div>
            {styleLabel && (
              <div className={`project-info-kv-row${stylePath ? " is-style-link" : ""}`}>
                <dt>Style</dt>
                <dd className={!stylePath && styleLabel.startsWith("@") ? "project-info-style" : undefined} title={!stylePath ? styleLabel : undefined}>
                  <StyleRowValue path={stylePath} label={styleLabel} sync={styleSync} onClose={() => setOpen(false)} />
                </dd>
              </div>
            )}
          </dl>

          <div role="separator" className="project-info-menu-sep" />

          <button
            type="button"
            role="menuitem"
            className="project-info-action"
            onClick={() => {
              setOpen(false);
              useUiStore.getState().setProjectSettingsOpen(true);
            }}
          >
            <Icon name="monitor" size={14} />
            <span>Project settings…</span>
          </button>
        </div>
      )}
    </div>
  );
}
