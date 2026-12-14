import { useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProjectSummary } from "@scarlet/shared";
import { useLoaderData, useLocation, useNavigate, useParams } from "react-router-dom";
import { activeDevice, clientForDevice } from "../../lib/client";
import { deviceName, peerStatus } from "../../lib/deviceScope";
import { blurOnPointerClick, useHotkeys } from "../../lib/hotkeys";
import { useDeviceList } from "../../lib/linkedDevices";
import { PageCovered } from "../../lib/pageVisibility";
import { player } from "../../lib/player";
import { projectNotFound } from "../../lib/requestError";
import { readSettings } from "../../lib/settingsSaves";
import { onFlushSaves } from "../../lib/pendingSaves";
import { captureProjectPlace } from "../../lib/updatePlace";
import { useUiStore } from "../../stores/ui";
import { BootSplash } from "./BootSplash";
import { usePlayerStore } from "../../stores/player";
import { ProjectTabCache } from "../../stores/projectTabCache";
import { useProjectStore } from "../../stores/project";
import {
  closeTrashedTab, gridTabs, loadTabs, PROJECT_TRASHED, previewRevision, projectTab, reorderTabs, saveTabs, tabAddress, tabKey, tabPlace, type ProjectTab, type TabSession,
} from "../../stores/projectTabs";
import { matchesShortcut } from "../../stores/shortcuts";
import { GridPreview } from "../player/GridPreview";
import type { Workspace } from "../player/GridPreviewPlayback";
import { Icon } from "../ui/primitives";
import { ProjectDeskContext, type RailStatus } from "./ProjectDeskContext";
import { LibraryOpen, type openFromLibrary } from "./openFromLibrary";
import { ProjectLayout } from "./ProjectLayout";
import { ProjectTabs } from "./ProjectTabs";
import "./project-desk.css";

function useCatalog(enabled: boolean, tabs: ProjectTab[]) {
  const list = useProjectStore(s => enabled ? s.list : undefined);
  const { view, peers } = useDeviceList(enabled);
  const [local, setLocal] = useState<ProjectSummary[]>();
  // A linked catalog can be stale. Only the owning computer can confirm a missing tab.
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    for (const tab of tabs) {
      if (tab.device === (activeDevice || undefined)) continue;
      const peer = peers.find(p => p.id === tab.device);
      if (tab.device && (!peer || peerStatus(view?.peers.find(p => p.id === tab.device) ?? peer) !== "online")) continue;
      const projects = tab.device ? peer?.projects : local;
      if (!projects || projects.some(p => p.id === tab.id)) continue;
      void clientForDevice(tab.device).projectHeader(tab.id).catch(err => {
        if (live && projectNotFound(err, tab.id)) closeTrashedTab(tab.key);
      });
    }
    return () => { live = false; };
  }, [enabled, tabs, peers, view, local]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const refresh = () => {
      if (document.hidden) return;
      void useProjectStore.getState().loadList();
      if (activeDevice) void clientForDevice().projects().then(data => {
        if (live) setLocal(data.projects);
      }).catch(() => { /* Keep the last local list while reconnecting. */ });
    };
    if (activeDevice) refresh();
    const timer = window.setInterval(refresh, 10_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled]);
  return useMemo(() => {
    if (!list) return new Map<string, ProjectTab>();
    const entries = list.map(p => projectTab(p, activeDevice || undefined));
    if (activeDevice && local) entries.push(...local.map(p => projectTab(p)));
    for (const peer of peers) {
      if (peer.id === view?.device.id || peer.id === activeDevice) continue;
      const offline = peerStatus(view?.peers.find(p => p.id === peer.id) ?? peer) !== "online";
      entries.push(...peer.projects.map(p => projectTab(p, peer.id, offline)));
    }
    return new Map(entries.map(tab => [tab.key, tab]));
  }, [list, local, peers, view]);
}

type Command = { sequence: number; playing: boolean };
const playAfterSwitch = "scarlet.playAfterComputerSwitch";

export function ProjectRoute() {
  const prepared = useLoaderData<typeof openFromLibrary>();
  return <LibraryOpen.Provider value={prepared}><ProjectDesk /></LibraryOpen.Provider>;
}

/** Tabs belong to this window. Opening a linked project must not adopt that computer's preference. */
export function ProjectDesk() {
  const here = useUiStore(s => s.alphaFeaturesLoaded ? s.alphaFeatures.projectTabs : undefined);
  const [localChoice, setLocalChoice] = useState<boolean>();
  const covered = useContext(PageCovered);
  useEffect(() => {
    if (!activeDevice || covered) return;
    let live = true;
    void readSettings(clientForDevice()).then(({ settings }) => {
      if (live) setLocalChoice(settings.alphaFeatures?.projectTabs === true);
    }).catch(() => { if (live) setLocalChoice(previous => previous ?? false); });
    return () => { live = false; };
  }, [covered]);
  const enabled = activeDevice ? localChoice : here;
  // Resolve the layout before opening a project so a late settings response never opens it twice.
  if (enabled === undefined) return <BootSplash />;
  return <Projects tabbed={enabled} />;
}

/** The rail follows the route. The monitors live outside it so switching the rail keeps their streams and clocks. */
function Projects({ tabbed }: { tabbed: boolean }) {
  const covered = useContext(PageCovered);
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const device = activeDevice || undefined;
  const key = tabKey(id, device);
  const project = useProjectStore(s => tabbed && s.current?.id === id ? s.current.project : undefined);
  const ready = useProjectStore(s => tabbed && s.listStatus === "ready");
  const [cache] = useState(() => new ProjectTabCache());
  const [changed, setSaved] = useState<TabSession>();
  const initial = useMemo(() => tabbed ? loadTabs() : { tabs: [], places: new Map(), grid: false, visible: [] }, [tabbed]);
  const saved: TabSession = changed ?? initial;
  const catalog = useCatalog(tabbed, saved.tabs);
  // A fresh link to a project in Trash still offers Restore. An existing tab should just close.
  const directLink = useRef(initial.tabs.some(t => t.key === key) ? undefined : key);
  useLayoutEffect(() => {
    if (project || directLink.current !== key) directLink.current = undefined;
  }, [key, project]);
  const missing = useProjectStore(s => tabbed && s.missingProjectId === id);
  const closeMissing = missing && directLink.current !== key;
  const latest = useRef(saved);
  const [rail, reportStatus] = useState<RailStatus>();
  const { places } = saved;
  // Expanding a different monitor should go straight from the grid to its full player.
  const [expanding, setExpanding] = useState<string>();
  const failed = useProjectStore(s => tabbed && s.status === "error");
  const grid = tabbed && (saved.grid || (!!expanding && !failed && (expanding !== key || !project)));
  useLayoutEffect(() => {
    if (expanding && !grid) setExpanding(undefined);
  }, [expanding, grid]);
  const previews = useRef(new Map<string, Workspace>());
  const sequence = useRef(0);
  const [commands, setCommands] = useState(new Map<string, Command>());
  const [playing, setPlaying] = useState(new Set<string>());
  const closing = useRef<string | undefined>(undefined);

  const tabs = useMemo(() => {
    if (!tabbed) return [];
    const open = saved.tabs.filter(t => t.key !== closing.current &&
      (t.key === key || !ready || t.device !== device || catalog.has(t.key))).map(t => catalog.get(t.key) ?? t);
    const index = open.findIndex(t => t.key === key);
    const active = catalog.get(key) ?? open[index] ?? { id, device, key, name: "Opening project…" };
    if (closing.current !== key) {
      const tab = project ? { ...active, name: project.name, head: project.head, settings: project.settings } : active;
      if (project && rail?.id === id) {
        tab.pendingChanges = rail.need;
        tab.activity = tab.activity?.filter(a => a.kind !== "editing") ?? [];
        if (rail.working) tab.activity.unshift({ kind: "editing" });
      }
      open[index < 0 ? open.length : index] = tab;
    }
    return open;
  }, [tabbed, saved.tabs, key, id, device, catalog, ready, project, rail]);
  const visible = gridTabs(tabs, key, saved.visible);
  const visibleKeys = visible.map(t => t.key);
  const session = { tabs, places, grid: saved.grid, fromGrid: saved.fromGrid, visible: visibleKeys };
  const active = tabs.find(t => t.key === key);

  // A project opened from the library joins the existing row. Switching computers reloads the window.
  useLayoutEffect(() => {
    if (!tabbed) {
      cache.retain([], device);
      setSaved(undefined);
      return;
    }
    if (closing.current && closing.current !== key) closing.current = undefined;
    if (tabs.length !== saved.tabs.length || tabs.some((t, i) => t.key !== saved.tabs[i]?.key || t.name !== saved.tabs[i]?.name)
      || visibleKeys.join() !== saved.visible.join()) setSaved(session);
    cache.retain(tabs, device);
    latest.current = session;
    saveTabs(session);
  }, [tabbed, tabs, grid]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (grid && project) usePlayerStore.getState().setTime(places.get(key)?.time ?? 0);
  }, [grid, key, !!project]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!tabbed) return;
    const flush = () => saveTabs(latest.current);
    const stop = onFlushSaves(flush);
    // The grid updates four independent clocks without rerendering the desk.
    const timer = grid ? window.setInterval(flush, 2000) : undefined;
    window.addEventListener("pagehide", flush);
    return () => {
      stop();
      window.clearInterval(timer);
      window.removeEventListener("pagehide", flush);
    };
  }, [tabbed, grid]);

  function remember() {
    if (covered || grid || !project) return;
    const path = captureProjectPlace(location);
    const params = new URLSearchParams(path?.split("?")[1]);
    places.set(key, tabPlace(params, usePlayerStore.getState().time));
    player.pause();
  }

  // Only release playback once the grid actually leaves. An expansion can be cancelled while it loads.
  const monitorKeys = visibleKeys.join();
  useLayoutEffect(() => {
    const keep = new Set(visibleKeys);
    for (const k of previews.current.keys()) if (!keep.has(k)) previews.current.delete(k);
    setCommands(prev => prev.size ? new Map([...prev].filter(([k]) => grid && keep.has(k))) : prev);
    setPlaying(prev => prev.size ? new Set([...prev].filter(k => grid && keep.has(k))) : prev);
  }, [grid, monitorKeys]); // eslint-disable-line react-hooks/exhaustive-deps

  // Tiles have their own play state, separate from the editor's transport.
  // Pause pending starts as well as playing tiles without dropping their decoders.
  useLayoutEffect(() => {
    if (!grid || !covered) return;
    const pause = { sequence: ++sequence.current, playing: false };
    setCommands(new Map(visibleKeys.map(k => [k, pause])));
  }, [covered, grid, monitorKeys]); // eslint-disable-line react-hooks/exhaustive-deps

  function change(next: TabSession) {
    latest.current = next;
    saveTabs(next);
    setSaved(next);
  }

  function select(tab: ProjectTab, showGrid: boolean, open = tabs, replace = false) {
    if (tab.key === key && grid === showGrid && !expanding) return;
    setExpanding(grid && !showGrid && tab.device === device && (tab.key !== key || !project) ? tab.key : undefined);
    if (!closing.current) {
      const current = useProjectStore.getState().current;
      if (current?.id === id && tab.key !== key && tab.device === device) cache.remember(current);
      remember();
    }
    const nextTabs = open.some(t => t.key === tab.key) ? open : [...open, tab];
    const nextVisible = gridTabs(nextTabs, tab.key, visibleKeys).map(t => t.key);
    change({ tabs: nextTabs, places, grid: showGrid, visible: nextVisible,
      fromGrid: !showGrid && (grid || saved.fromGrid) });
    const place = places.get(tab.key);
    // A monitor always shows the working cut. A full tab can also reopen the review the editor left.
    const address = tabAddress(tab, showGrid ? undefined : grid && place ? { time: place.time, speed: place.speed } : place);
    // The router also sees in-page query cleanup. A tab switch is unambiguous even when two
    // computers have copies of the same project and the destination has no device parameter.
    if (tab.device !== device) window.location.replace(address);
    else if (tab.key !== key || !showGrid) void navigate(address, { replace: replace || tab.key === key });
  }

  function leavingForLibrary() {
    remember();
    change({ ...session, grid: false, fromGrid: false });
  }

  function close(tab: ProjectTab, deleted = false) {
    const { tabs, visible, places } = latest.current;
    const remaining = tabs.filter(t => t.key !== tab.key);
    places.delete(tab.key);
    if (tab.key !== key) {
      change({ ...latest.current, tabs: remaining, visible: gridTabs(remaining, key, visible).map(t => t.key) });
      return;
    }
    closing.current = key;
    player.pause();
    const next = remaining[tabs.indexOf(tab)] ?? remaining.at(-1);
    if (next) select(next, grid, remaining, deleted);
    else {
      change({ tabs: [], places, grid: false, visible: [] });
      void navigate("/", { replace: deleted, state: { closeProject: true } });
    }
  }

  const onTrashed = useEffectEvent((event: Event) => {
    const tab = latest.current.tabs.find(t => t.key === (event as CustomEvent<string>).detail);
    if (!tab) return;
    // Projects already removed this tab from storage. Never navigate away from
    // the library to select its neighbor while the shell disposes this editor.
    if (covered && tab.key === key) {
      closing.current = key;
      latest.current = loadTabs();
      return;
    }
    close(tab, true);
  });
  useLayoutEffect(() => {
    if (!tabbed) return;
    window.addEventListener(PROJECT_TRASHED, onTrashed);
    return () => window.removeEventListener(PROJECT_TRASHED, onTrashed);
  }, [tabbed]);

  useLayoutEffect(() => {
    if (closeMissing) closeTrashedTab(key);
  }, [closeMissing, key]);

  function playSelected(start: boolean) {
    const command = { sequence: ++sequence.current, playing: start };
    setCommands(prev => new Map(prev).set(key, command));
  }

  // Selecting a project on another computer reloads the window. Carry that click across once.
  useEffect(() => {
    if (!tabbed) return;
    try {
      const target = sessionStorage.getItem(playAfterSwitch);
      if (!target) return;
      sessionStorage.removeItem(playAfterSwitch);
      if (grid && active && target === key) playSelected(true);
    } catch { /* Session storage is optional. */ }
  }, [tabbed]);

  useHotkeys(event => {
    if (!grid || !active || !matchesShortcut(event, "playPause")) return;
    event.preventDefault();
    if (!event.repeat) playSelected(!playing.has(key));
  });

  const [playerToolsHost, setPlayerToolsHost] = useState<HTMLDivElement | null>(null);
  const showTabs = !grid && tabs.length > 1;
  const controls = tabbed && <ProjectTabs toolsRef={setPlayerToolsHost} tabs={tabs} activeKey={key} grid={grid} fromGrid={saved.fromGrid}
    available={[...catalog.values()]}
    onSelect={tab => select(tab, grid)}
    onClose={close}
    onReorder={(from, to) => {
      const ordered = reorderTabs(tabs, from, to);
      change({ ...session, tabs: ordered, visible: gridTabs(ordered, key, []).map(t => t.key) });
    }}
    onGrid={() => active && select(active, !grid)}
    onProjects={() => { leavingForLibrary(); void navigate("/"); }} />;
  // Only the tab controls and grid come and go. Keeping the editor in the same
  // slot preserves its player and project subscription when the preference changes.
  return <>
    {showTabs && controls}
    <div className={tabbed ? "project-desk-body" : "contents"} data-grid={grid || undefined}>
      <div className={tabbed ? "project-desk-editor" : "contents"}>
        <ProjectDeskContext.Provider value={tabbed ? {
          playerToolsHost: showTabs ? playerToolsHost : null,
          singleProjectMenu: !grid && !showTabs && controls,
          expandGrid: grid ? () => change({ ...session, grid: false, fromGrid: true }) : undefined,
          returnToGrid: !grid && saved.fromGrid && active ? () => select(active, true) : undefined,
          cache, leavingForLibrary, reportStatus,
        } : null}>
          {!closeMissing && <ProjectLayout tabbed={tabbed} />}
        </ProjectDeskContext.Provider>
      </div>
      {grid && <div className="project-grid-stage" data-tauri-drag-region>
        {controls}
        <div className="project-grid" data-count={visible.length} role="group" aria-label="Project previews" data-tauri-drag-region>
          {visible.map(tab => {
            const selected = tab.key === key;
            const choose = () => select(tab, true);
            const previewAspect = tab.offline || tab.head === null || tab.duration === 0 ? null
              : tab.settings && tab.settings.width / tab.settings.height;
            return <section key={tab.key} className="project-monitor" data-selected={selected} aria-label={tab.name}>
              <header>
                <button className="project-monitor-name" type="button" onClick={e => { blurOnPointerClick(e); choose(); }} aria-pressed={selected}
                  title={'Edit ' + tab.name + (tab.device ? ' · ' + deviceName(tab.device) : '')}>
                  <span>{tab.name}</span>
                  {tab.offline ? <small>Offline</small> : <>
                    {tab.activity?.some(a => !a.paused) && <span className="project-activity-mark" data-state="working" aria-label="Working" />}
                    {!!tab.pendingChanges && <small>{tab.pendingChanges} to review</small>}
                  </>}
                </button>
                <button type="button" className="btn-icon" title={'Expand ' + tab.name} aria-label={'Expand ' + tab.name}
                  onClick={e => { blurOnPointerClick(e); select(tab, false); }}><Icon name="fullscreen" /></button>
                <button type="button" className="project-tab-close" title={`Close ${tab.name}`} aria-label={`Close ${tab.name}`}
                  onClick={() => close(tab)}><Icon name="x" size={12} /></button>
              </header>
              <GridPreview previewAspect={previewAspect} cache={previews.current} projectId={tab.id} device={tab.device} revision={previewRevision(tab)}
                name={tab.name} initialTime={places.get(tab.key)?.time ?? 0} speed={places.get(tab.key)?.speed}
                onSelect={start => {
                  if (tab.device === device) return choose();
                  if (start) {
                    try { sessionStorage.setItem(playAfterSwitch, tab.key); }
                    catch { /* Still open the project if storage is unavailable. */ }
                  }
                  choose();
                  return "reloading";
                }} playback={commands.get(tab.key)}
                onTime={time => {
                  places.set(tab.key, { time, speed: places.get(tab.key)?.speed });
                  if (selected && useProjectStore.getState().current?.id === id) usePlayerStore.getState().setTime(time);
                }}
                onPlaying={value => setPlaying(prev => {
                  if (prev.has(tab.key) === value) return prev;
                  const next = new Set(prev);
                  if (value) next.add(tab.key);
                  else next.delete(tab.key);
                  return next;
                })} />
            </section>;
          })}
        </div>
      </div>}
    </div>
  </>;
}
