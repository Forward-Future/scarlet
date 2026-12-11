import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { clientForDevice } from "../../lib/client";
import { deviceName } from "../../lib/deviceScope";
import { blurOnPointerClick } from "../../lib/hotkeys";
import type { ProjectTab } from "../../stores/projectTabs";
import { interactiveFrameUrl } from "../review/thumbs";
import { Icon } from "../ui/primitives";
import { Dropdown, MenuItem } from "./WorkspaceNavigation";
import "./project-tabs.css";

interface ProjectTabsProps {
  tabs: ProjectTab[];
  activeKey: string;
  grid: boolean;
  allPlaying: boolean;
  fromGrid?: boolean;
  available: ProjectTab[];
  onSelect: (tab: ProjectTab) => void;
  onClose: (tab: ProjectTab) => void;
  onReorder: (from: string, to: string) => void;
  onGrid: () => void;
  onPlayAll: () => void;
  onProjects: () => void;
}

function Poster({ tab }: { tab: ProjectTab }) {
  const src = !tab.offline && tab.poster && interactiveFrameUrl(clientForDevice(tab.device).frameUrl(tab.poster.mediaId, tab.poster.time, 96));
  return <span className="project-tab-poster" aria-hidden="true">
    <Icon name="film" size={13} />
    {src && <img key={src} src={src} alt="" loading="lazy" draggable={false} onError={e => { e.currentTarget.hidden = true; }} />}
  </span>;
}

const activityName = { editing: "Scarlet is editing", importing: "Importing", caching: "Caching", transcribing: "Transcribing" };

function tabStatus(tab: ProjectTab) {
  if (tab.offline) return "Offline";
  const working = tab.activity?.find(item => !item.paused);
  return [working && activityName[working.kind], tab.pendingChanges ? `${tab.pendingChanges} to review` : ""].filter(Boolean).join(" · ");
}

function Status({ tab }: { tab: ProjectTab }) {
  if (tab.offline) return <span className="project-tab-offline">Offline</span>;
  return <>
    {tab.activity?.some(item => !item.paused) && <span className="project-activity-mark" data-state="working" aria-hidden="true" />}
    {!!tab.pendingChanges && <span className="project-tab-review" aria-hidden="true">{tab.pendingChanges}</span>}
  </>;
}

function OpenProjectMenu({ tabs, available, onSelect, onProjects }: Pick<ProjectTabsProps, "tabs" | "available" | "onSelect" | "onProjects">) {
  const open = new Set(tabs.map(tab => tab.key));
  const choices = available.filter(tab => !open.has(tab.key));
  return <Dropdown label="Open project in a tab" align="right" floating width={290}
    button={<span className="btn-icon" title="Open project in a tab"><Icon name="plus" size={16} /></span>}>
    {close => <>
      <MenuItem onClick={() => { close(); onProjects(); }}><Icon name="folder" size={16} />All projects</MenuItem>
      {choices.length > 0 && <div className="my-1 border-t border-line" />}
      {choices.map(tab => <MenuItem key={tab.key} disabled={tab.offline} description={tabStatus(tab)}
        onClick={() => { close(); onSelect(tab); }}>
        <Poster tab={tab} />
        <span className="flex-1 min-w-0">
          <span className="block truncate">{tab.name}</span>
          {tab.device && <span className="block text-muted truncate text-xs">{deviceName(tab.device)}</span>}
        </span>
        <Status tab={tab} />
      </MenuItem>)}
    </>}
  </Dropdown>;
}

export function ProjectTabs({ tabs, activeKey, grid, allPlaying, fromGrid, available, onSelect, onClose, onReorder, onGrid, onPlayAll, onProjects }: ProjectTabsProps) {
  const strip = useRef<HTMLDivElement>(null);
  const activeIndex = tabs.findIndex(tab => tab.key === activeKey);
  const drag = useRef<{ start: number; from: string; target?: string } | null>(null);
  const [insertion, setInsertion] = useState<{ key: string; after: boolean } | null>(null);
  const dragged = useRef(false);

  useLayoutEffect(() => {
    const row = strip.current;
    if (!row) return;
    const reveal = () => row.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(row);
    // A mouse without a horizontal wheel still has to reach every open project.
    const scroll = (event: WheelEvent) => {
      if (!event.deltaY || event.deltaX || event.ctrlKey || event.metaKey || row.scrollWidth <= row.clientWidth) return;
      event.preventDefault();
      row.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
    };
    row.addEventListener("wheel", scroll, { passive: false });
    return () => {
      row.removeEventListener("wheel", scroll);
      observer.disconnect();
    };
  }, [activeIndex, activeKey, grid, tabs.length]);

  function focusTab(index: number) {
    strip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]?.focus();
  }

  function focusAfterClose(index: number) {
    focusTab(index !== activeIndex ? activeIndex : index + 1 < tabs.length ? index + 1 : index - 1);
  }

  function navigate(event: KeyboardEvent, index: number) {
    if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 :
      event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length :
      event.key === "ArrowRight" ? (index + 1) % tabs.length : -1;
    if (next < 0 && event.key !== "Delete") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Delete") {
      focusAfterClose(index);
      onClose(tabs[index]!);
    } else {
      focusTab(next);
      onSelect(tabs[next]!);
    }
  }

  // Pointer capture keeps reordering inside the window, independent of the desktop file-drop handler.
  function move(event: PointerEvent) {
    const row = strip.current;
    const moving = drag.current;
    if (!row || !moving || (!dragged.current && Math.abs(event.clientX - moving.start) < 5)) return;
    dragged.current = true;
    const edge = row.getBoundingClientRect();
    if (event.clientX < edge.left + 16) row.scrollLeft -= 12;
    else if (event.clientX > edge.right - 16) row.scrollLeft += 12;
    const boxes = row.querySelectorAll<HTMLElement>("[data-project-tab]");
    const index = Array.from(boxes).findIndex(box => event.clientX <= box.getBoundingClientRect().right);
    const target = tabs[index < 0 ? tabs.length - 1 : index];
    if (!target || target.key === moving.target) return;
    moving.target = target.key;
    setInsertion(target.key === moving.from ? null :
      { key: target.key, after: tabs.indexOf(target) > tabs.findIndex(tab => tab.key === moving.from) });
  }

  function endDrag(drop: boolean) {
    const moving = drag.current;
    drag.current = null;
    setInsertion(null);
    if (drop && moving?.target && moving.target !== moving.from) onReorder(moving.from, moving.target);
  }

  return <header className="project-tabs" data-tauri-drag-region="deep">
    <div className="project-tabs-scroll" role="tablist" aria-label="Open projects" ref={strip}>
      {tabs.map((tab, index) => {
        const active = tab.key === activeKey;
        const status = [tab.device && deviceName(tab.device), tabStatus(tab)].filter(Boolean).join(" · ");
        return <div key={tab.key} className="project-tab" data-project-tab={tab.key} data-active={active}
          data-insert={insertion?.key === tab.key ? insertion.after ? "after" : "before" : undefined}
          data-tauri-drag-region="false">
          <button type="button" role="tab" aria-label={tab.name} aria-description={status || undefined}
            title={[tab.name, status].filter(Boolean).join(" · ")} aria-selected={active} tabIndex={active ? 0 : -1}
            onKeyDown={event => navigate(event, index)}
            onPointerDown={event => {
              dragged.current = false;
              if (event.button !== 0 || event.pointerType === "touch") return;
              drag.current = { start: event.clientX, from: tab.key };
              event.currentTarget.setPointerCapture?.(event.pointerId);
            }}
            onPointerMove={move} onPointerUp={() => endDrag(true)}
            onPointerCancel={() => endDrag(false)} onLostPointerCapture={() => endDrag(false)}
            onClick={event => {
              blurOnPointerClick(event);
              if (!dragged.current || !event.detail) onSelect(tab);
            }}>
            <Poster tab={tab} /><span className="project-tab-name">{tab.name}</span><Status tab={tab} />
          </button>
          <button type="button" className="project-tab-close" aria-label={`Close ${tab.name} tab`} title={`Close ${tab.name} tab`}
            onClick={event => {
              if (!event.detail) focusAfterClose(index);
              onClose(tab);
            }}><Icon name="x" size={12} /></button>
        </div>;
      })}
    </div>
    <OpenProjectMenu tabs={tabs} available={available} onSelect={onSelect} onProjects={onProjects} />
    <div className="project-tabs-actions">
      {grid && tabs.length > 1 && <button type="button" className="project-play-all" title={allPlaying ? "Pause all visible projects" : "Play all visible projects"}
        onClick={event => { blurOnPointerClick(event); onPlayAll(); }}>
        <Icon name={allPlaying ? "pause" : "play"} size={13} />{allPlaying ? "Pause all" : "Play all"}
      </button>}
      <button type="button" title={grid ? "Return to tabs" : fromGrid ? "Back to grid" : "Show up to four projects in a grid"} aria-pressed={grid}
        onClick={event => { blurOnPointerClick(event); onGrid(); }}>
        <Icon name={grid ? "stack" : "library"} size={15} />{grid ? "Tabs" : fromGrid ? "Back to grid" : "Grid"}
      </button>
    </div>
  </header>;
}
