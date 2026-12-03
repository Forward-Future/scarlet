import { useEffect, useRef, useState } from "react";
import type { LinkedDevicesView } from "@scarlet/shared";
import type { MediaAsset, ProjectSettings } from "@scarlet/timeline";
import { activeDevice } from "../../lib/client";
import { deviceName } from "../../lib/deviceScope";
import { fmtBytes, plural } from "../../lib/format";
import { useDeviceList } from "../../lib/linkedDevices";
import { lastStorageScan } from "../../lib/storage";
import { useProjectStore } from "../../stores/project";
import { useStyleGuidesStore } from "../../stores/styleGuides";
import { useUiStore } from "../../stores/ui";
import { Icon } from "../ui/primitives";

type DotTone = "ok" | "bad" | "dim";
type WsStatus = "connecting" | "open" | "closed";

export interface ComputerDisplay {
  /** Shown beside the project name on the top-bar button when linked computers are in use. */
  pill?: { name: string; tone: DotTone };
  /** Always shown inside the dropdown so the editor can verify where the project lives. */
  menu: { text: string; tone: DotTone };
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
    const name = peer?.name || deviceName(remoteId);
    const online = peer ? peer.online : wsStatus !== "closed";
    const tone: DotTone = online ? "ok" : "bad";
    return {
      pill: { name, tone },
      menu: { text: online ? `On ${name}` : `On ${name} · Offline`, tone },
    };
  }
  const localName = devices?.device.name;
  const hasPeers = (devices?.peers.length ?? 0) > 0;
  if (hasPeers && localName) {
    const tone: DotTone = devices?.state === "on" ? "ok" : "dim";
    return {
      pill: { name: localName, tone },
      menu: { text: `On ${localName} · This computer`, tone },
    };
  }
  return {
    menu: { text: localName ? `On ${localName}` : "On this computer", tone: "dim" },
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

/**
 * Quiet centered project title over the video player (Option 1 + Clean list dropdown):
 * shows the project name (and computer badge when linked computers are active), and opens
 * a flat Scarlet menu with where the project lives, format, media, style, and Project settings.
 */
export function ProjectInfoPill() {
  const project = useProjectStore(s => s.current?.project);
  const media = useProjectStore(s => s.current?.media);
  const styleGuides = useStyleGuidesStore(s => s.styleGuides);
  const wsStatus = useUiStore(s => s.wsStatus);
  const { view: devices } = useDeviceList();

  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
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
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  if (!project) return null;

  const computer = describeProjectComputer({ activeDevice, devices, wsStatus });

  const format = formatSummary(project.settings);
  const mediaText = mediaSummary(project.id, media ?? [], !!activeDevice);
  const defaultStyle = styleGuides.find(g => g.isDefault);
  const styleLabel = project.styleGuide?.name ?? (defaultStyle ? `@${defaultStyle.name}` : undefined);
  const triggerLabel = computer.pill
    ? `Project: ${project.name}, on ${computer.pill.name}`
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
        title={open ? undefined : "Project info"}
        onClick={() => setOpen(v => !v)}
      >
        <span className="project-info-name">{project.name}</span>
        {computer.pill && (
          <>
            <span className="project-info-sep" aria-hidden>·</span>
            <span className="project-info-device">
              <span className={`project-info-dot is-${computer.pill.tone}`} aria-hidden />
              <span className="project-info-device-name">{computer.pill.name}</span>
            </span>
          </>
        )}
        <span className={`project-info-chev${open ? " is-open" : ""}`}>
          <Icon name="down" size={11} />
        </span>
      </button>

      {open && (
        <div className="project-info-menu" role="menu" aria-label="Project info">
          <div className="project-info-menu-head">
            <div className="project-info-menu-title" title={project.name}>{project.name}</div>
            <div className="project-info-menu-device">
              <span className={`project-info-dot is-${computer.menu.tone}`} aria-hidden />
              <span>{computer.menu.text}</span>
            </div>
          </div>

          <div role="separator" className="project-info-menu-sep" />

          <dl className="project-info-kv">
            <div className="project-info-kv-row">
              <dt>Format</dt>
              <dd className="tnum">{format}</dd>
            </div>
            <div className="project-info-kv-row">
              <dt>Media</dt>
              <dd className="tnum">{mediaText}</dd>
            </div>
            {styleLabel && (
              <div className="project-info-kv-row">
                <dt>Style</dt>
                <dd className={styleLabel.startsWith("@") ? "project-info-style" : undefined} title={styleLabel}>{styleLabel}</dd>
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
            <Icon name="settings" size={13} />
            <span>Project settings…</span>
          </button>
        </div>
      )}
    </div>
  );
}
