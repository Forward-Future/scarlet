import { useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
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
import { onFlushSaves, savesSettled } from "../../lib/pendingSaves";
import { openedElsewhere, readyForComputer } from "../../lib/switchComputer";
import { captureProjectPlace } from "../../lib/updatePlace";
import { useUiStore } from "../../stores/ui";
import { BootSplash } from "./BootSplash";
import { usePlayerStore } from "../../stores/player";
import { ProjectTabCache } from "../../stores/projectTabCache";
import { useProjectStore } from "../../stores/project";
import {
  closeTrashedTab, gridTabs, hasActiveEdit, loadTabs, PROJECT_TRASHED, previewRevision, projectTab, reorderTabs, saveTabs, tabAddress, tabKey, tabPlace, type ProjectTab, type TabSession,
} from "../../stores/projectTabs";
import { matchesShortcut } from "../../stores/shortcuts";
import { GridPreview } from "../player/GridPreview";
import type { Workspace } from "../player/GridPreviewPlayback";
import { Icon } from "../ui/primitives";
import { ProjectDeskContext, type RailStatus } from "./ProjectDeskContext";
import { LibraryOpen, type openFromLibrary } from "./openFromLibrary";
import { ProjectLayout } from "./ProjectLayout";
import { ProjectTabs } from "./ProjectTabs";
import { tabLoading } from "./tabLoading";
import { stillFit, TabCover, takeStill } from "./tabStill";
import "./project-desk.css";

function useCatalog(enabled: boolean, tabs: ProjectTab[]) {
  const list = useProjectStore(s => enabled ? s.list : undefined);
  const { view, peers } = useDeviceList(enabled);
  const [local, setLocal] = useState<ProjectSummary[]>();
  const device = activeDevice;
  const offline = useUiStore(s => !!device && s.wsStatus !== "open");
  // A linked catalog can be stale. Only the owning computer can confirm a missing tab.
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    for (const tab of tabs) {
      if (tab.device === (device || undefined)) continue;
      const peer = peers.find(p => p.id === tab.device);
      if (tab.device && (!peer || peerStatus(view?.peers.find(p => p.id === tab.device) ?? peer) !== "online")) continue;
      const projects = tab.device ? peer?.projects : local;
      if (!projects || projects.some(p => p.id === tab.id)) continue;
      void clientForDevice(tab.device).projectHeader(tab.id).catch(err => {
        if (live && projectNotFound(err, tab.id)) closeTrashedTab(tab.key);
      });
    }
    return () => { live = false; };
  }, [enabled, device, tabs, peers, view, local]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const refresh = () => {
      if (document.hidden) return;
      // The connection already retries. Keep local tabs current without probing an offline project host.
      if (!offline) void useProjectStore.getState().loadList();
      if (device) void clientForDevice().projects().then(data => {
        if (live) setLocal(data.projects);
      }).catch(() => { /* Keep the last local list while reconnecting. */ });
    };
    if (device) refresh();
    const timer = window.setInterval(refresh, 10_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, device, offline]);
  return useMemo(() => {
    if (!list) return new Map<string, ProjectTab>();
    const entries = list.map(p => projectTab(p, device || undefined));
    if (device && local) entries.push(...local.map(p => projectTab(p)));
    for (const peer of peers) {
      if (peer.id === view?.device.id || peer.id === device) continue;
      const offline = peerStatus(view?.peers.find(p => p.id === peer.id) ?? peer) !== "online";
      entries.push(...peer.projects.map(p => projectTab(p, peer.id, offline)));
    }
    return new Map(entries.map(tab => [tab.key, tab]));
  }, [device, list, local, peers, view]);
}

const playAfterSwitch = "scarlet.playAfterComputerSwitch";
/** How long the last saves of a tab may take before its neighbor on another computer loads the window again instead. */
const LAST_SAVES_MS = 3000;

/** Runs once what is on screen now has been drawn, or shortly after in a window that isn't drawing. Returns a way to call it off. */
function afterPaint(run: () => void) {
  let waiting = true;
  const once = () => {
    if (!waiting) return;
    waiting = false;
    window.clearTimeout(timer);
    run();
  };
  const timer = window.setTimeout(once, 100);
  requestAnimationFrame(() => window.setTimeout(once));
  return () => { waiting = false; window.clearTimeout(timer); };
}

export function ProjectRoute() {
  const prepared = useLoaderData<typeof openFromLibrary>();
  return <LibraryOpen.Provider value={prepared}><ProjectDesk /></LibraryOpen.Provider>;
}

/** Tabs belong to this window. Opening a linked project must not adopt that computer's preference. */
export function ProjectDesk() {
  const here = useUiStore(s => s.alphaFeaturesLoaded ? s.alphaFeatures.projectTabs : undefined);
  const [localChoice, setLocalChoice] = useState<boolean>();
  const covered = useContext(PageCovered);
  const device = activeDevice;
  useEffect(() => {
    if (!device || covered) return;
    let live = true;
    void readSettings(clientForDevice()).then(({ settings }) => {
      if (live) setLocalChoice(settings.alphaFeatures?.projectTabs === true);
    }).catch(() => { if (live) setLocalChoice(previous => previous ?? false); });
    return () => { live = false; };
  }, [covered, device]);
  // A tab on another computer opens before its settings are read. The tabs it was picked from are on.
  const known = useRef<boolean>(undefined);
  const enabled = (device ? localChoice : here) ?? known.current;
  useLayoutEffect(() => { known.current = enabled; }, [enabled]);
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
  // Selection owns the sidebar. Only one tile can own playback, including a pending start or a hold.
  const [playingKey, setPlayingKey] = useState<string>();
  const closing = useRef<string | undefined>(undefined);
  /** The tab closed last while it was on screen, and where it was in the row. */
  const closed = useRef<{ tab: ProjectTab; index: number }>(undefined);
  // A picked tab shows a still or loads at once, and opens once that is on screen (tabStill.ts, tabLoading.ts).
  const [cover] = useState(() => new TabCover());
  const slot = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<string>();
  /** The tab on its way, and what stops it. */
  const leaving = useRef<{ to: string; stop: () => void }>(undefined);
  // The tab whose editor is closed already, while its saves reach the computer it is on.
  const [left, setLeft] = useState<string>();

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

  // A project opened from the library joins the existing row.
  useLayoutEffect(() => {
    if (!tabbed) {
      cache.retain([]);
      setSaved(undefined);
      // The Grid on screen goes with the tabs: the project now opens in its full editor, and is there when they come back.
      // One saved from the last session stays, since a choice that couldn't be read yet looks the same as off.
      const left = latest.current;
      if (left.grid || left.fromGrid) {
        latest.current = { ...left, grid: false, fromGrid: false };
        saveTabs(latest.current);
      }
      return;
    }
    if (closing.current && closing.current !== key) closing.current = undefined;
    if (tabs.length !== saved.tabs.length || tabs.some((t, i) => t.key !== saved.tabs[i]?.key || t.name !== saved.tabs[i]?.name)
      || visibleKeys.join() !== saved.visible.join()) setSaved(session);
    cache.retain(tabs);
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
    setPlayingKey(prev => grid && !covered && prev && keep.has(prev) ? prev : undefined);
  }, [grid, covered, monitorKeys]); // eslint-disable-line react-hooks/exhaustive-deps

  function change(next: TabSession) {
    latest.current = next;
    saveTabs(next);
    setSaved(next);
  }

  const [playerToolsHost, setPlayerToolsHost] = useState<HTMLDivElement | null>(null);
  const showTabs = !grid && tabs.length > 1;
  /**
   * Puts the picked tab on screen as it was left, or loading if no still of it fits: it hasn't been opened here yet, or
   * was last seen at another size. `moves`: the editor changes size with it.
   */
  function showTab(tab: ProjectTab, moves = false) {
    const editor = slot.current?.parentElement;
    const fit = editor && !covered && stillFit(editor);
    if (!editor || !fit) return false;
    if (project && !cover.up && left !== key && !closing.current) cache.forProject(id).still = takeStill(editor, playerToolsHost);
    const own = moves || openedElsewhere(tab.id, tab.device) ? undefined : cache.peek(tab.id)?.still;
    if (own?.fit === fit) cover.show(slot.current!, playerToolsHost, own);
    else {
      const shape = tab.settings && tab.settings.width / tab.settings.height;
      cover.show(slot.current!, playerToolsHost, tabLoading(editor, playerToolsHost, shape || undefined), true);
    }
    return true;
  }

  /** The tab goes back to being the one on screen. */
  const settle = () => {
    setPicked(undefined);
    setLeft(undefined);
    cover.settle(() => {
      const { current, status, trashedProject } = useProjectStore.getState();
      // A computer that is slow to answer says so, with a way back to Projects.
      if (slot.current?.parentElement?.querySelector(".remote-reconnect-card")) return undefined;
      return current?.id === id || (status === "error" || trashedProject?.id === id ? undefined : false);
    });
  };
  // Its live editor is under the cover from this paint on.
  useLayoutEffect(settle, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  /**
   * The tab on its way stays shut: the editor went back, or somewhere else, before it opened. Everything is as it was
   * before that tab was picked. `here`: the editor closed for it opens again now, not when it is next in view.
   */
  function callOff(here = !covered) {
    if (!leaving.current) return;
    leaving.current.stop();
    leaving.current = undefined;
    setPicked(undefined);
    let next = latest.current;
    if (closing.current === key && closed.current) {
      // It was to take the place of the tab on screen, closed a moment ago.
      const { tab, index } = closed.current;
      const tabs = [...next.tabs.slice(0, index), tab, ...next.tabs.slice(index)];
      closing.current = undefined;
      next = { ...next, tabs, visible: gridTabs(tabs, key, next.visible).map(t => t.key) };
    }
    if (expanding) {
      setExpanding(undefined);
      next = { ...next, grid: true, fromGrid: false };
    }
    if (next !== latest.current) change(next);
    if (here && left === key) void comeBack();
    else if (!here || !stillOpening()) cover.lift();
  }
  /** Covers the tab on screen again if its project hasn't come yet: the editor under it is another tab's until then. */
  function stillOpening() {
    const { current, status } = useProjectStore.getState();
    if (!active || !current || current.id === id || status === "error") return false;
    const shown = showTab(active);
    settle();
    return shown;
  }
  /** The editor closed for another tab opens again as it was left. */
  async function comeBack() {
    if (active) showTab(active);
    // Its page can come back from an effect, where React can't render at once.
    await Promise.resolve();
    // A link into the project says itself where to go.
    if (active && !grid && !new URLSearchParams(location.search).has("t")) {
      void navigate(tabAddress(active, places.get(key)), { replace: true, flushSync: true });
    }
    settle();
  }
  useLayoutEffect(() => {
    if (covered) {
      callOff();
      cover.lift();
    } else if (left === key && !leaving.current) void comeBack();
  }, [cover, covered]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { leaving.current?.stop(); cover.lift(); }, [cover]);

  /** Opens a tab on another computer without loading the window again. */
  async function changeComputer(tab: ProjectTab, address: string) {
    let stopped = false;
    leaving.current = { to: tab.key, stop: () => { stopped = true; } };
    // A tab can close from an effect, where React can't render at once.
    await Promise.resolve();
    // Close the editor while the window is still on its computer: what it saves on the way out goes there.
    if (!stopped) flushSync(() => setLeft(key));
    const saved = await savesSettled(LAST_SAVES_MS);
    if (stopped) return;
    leaving.current = undefined;
    if (!saved) return window.location.replace(address);
    readyForComputer(tab.device ?? "");
    void navigate(address, { replace: true, flushSync: true });
  }

  const speaking = useUiStore(s => s.speaking);
  const [showVoiceNotice, setShowVoiceNotice] = useState(false);
  useEffect(() => { if (!speaking) setShowVoiceNotice(false); }, [speaking]);

  // Changing the project or grid can unmount the composer that owns the microphone.
  function holdForDictation() {
    if (!useUiStore.getState().speaking) return false;
    setShowVoiceNotice(true);
    return true;
  }

  function select(tab: ProjectTab, showGrid: boolean, open = tabs, replace = false) {
    if (tab.key === key && grid === showGrid && !expanding) return callOff();
    if (!replace && holdForDictation()) return;
    const away = !!leaving.current;
    if (tab.key === key) {
      callOff(false);
      setLeft(undefined);
    }
    leaving.current?.stop();
    leaving.current = undefined;
    const inPlace = tab.device === device || !openedElsewhere(tab.id, tab.device);
    setExpanding(grid && !showGrid && inPlace && (tab.key !== key || !project) ? tab.key : undefined);
    if (!closing.current && !away) {
      const current = useProjectStore.getState().current;
      if (current?.id === id && tab.key !== key) cache.remember(current);
      remember();
    }
    const nextTabs = open.some(t => t.key === tab.key) ? open : [...open, tab];
    // The tab row comes with a second tab and goes with it, which moves the editor. A project kept from before is there
    // at once then, unless the editor has to close first.
    const moves = !grid && showTabs !== nextTabs.length > 1;
    const atOnce = moves && tab.device === device && !!cache.peek(tab.id)?.workspace;
    const shown = inPlace && tab.key !== key && grid === showGrid && !atOnce && showTab(tab, moves);
    const nextVisible = gridTabs(nextTabs, tab.key, visibleKeys).map(t => t.key);
    change({ tabs: nextTabs, places, grid: showGrid, visible: nextVisible,
      fromGrid: !showGrid && (grid || saved.fromGrid) });
    const place = places.get(tab.key);
    // A monitor always shows the working cut. A full tab can also reopen the review the editor left.
    const address = tabAddress(tab, showGrid ? undefined : grid && place ? { time: place.time, speed: place.speed } : place);
    const go = () => {
      leaving.current = undefined;
      // The router also sees in-page query cleanup. A tab switch is unambiguous even when two
      // computers have copies of the same project and the destination has no device parameter.
      if (!inPlace) window.location.replace(address);
      else if (tab.device !== device) void changeComputer(tab, address);
      else if (tab.key !== key || !showGrid) void navigate(address, { replace: replace || tab.key === key });
    };
    if (!shown) return go();
    setPicked(tab.key);
    leaving.current = { to: tab.key, stop: afterPaint(go) };
  }

  function leavingForLibrary() {
    // An editor closed for another tab has its place already.
    if (leaving.current) callOff(false);
    else {
      remember();
      latest.current = session;
    }
    change({ ...latest.current, grid: false, fromGrid: false });
  }

  function close(tab: ProjectTab, deleted = false) {
    if (!deleted && tab.key === key && holdForDictation()) return;
    const { tabs, visible, places } = latest.current;
    const remaining = tabs.filter(t => t.key !== tab.key);
    const index = tabs.indexOf(tab);
    const heading = leaving.current?.to;
    places.delete(tab.key);
    // The tab on its way to replace one just closed leaves that to the next.
    if (tab.key !== key && !(closing.current === key && heading === tab.key)) {
      change({ ...latest.current, tabs: remaining, visible: gridTabs(remaining, key, visible).map(t => t.key) });
      if (heading === tab.key) callOff();
      return;
    }
    if (tab.key === key) closed.current = { tab, index };
    closing.current = key;
    player.pause();
    const next = remaining.find(t => t.key === heading) ?? remaining[index] ?? remaining.at(-1);
    if (next) select(next, grid, remaining, deleted);
    else {
      leaving.current?.stop();
      leaving.current = undefined;
      change({ tabs: [], places, grid: false, visible: [] });
      void navigate("/", { replace: deleted, state: { closeProject: true } });
    }
  }

  const onTrashed = useEffectEvent((event: Event) => {
    const gone = (event as CustomEvent<string>).detail;
    // Without tabs there is one editor. Behind Settings or Projects, the shell lets it go.
    if (!tabbed) {
      if (gone === key && !covered) void navigate("/", { replace: true, state: { closeProject: true } });
      return;
    }
    const tab = latest.current.tabs.find(t => t.key === gone);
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
    window.addEventListener(PROJECT_TRASHED, onTrashed);
    return () => window.removeEventListener(PROJECT_TRASHED, onTrashed);
  }, []);

  useLayoutEffect(() => {
    if (closeMissing) closeTrashedTab(key);
  }, [closeMissing, key]);

  // Selecting another computer's copy of a project loads the window again. Carry that click across once.
  useEffect(() => {
    if (!tabbed) return;
    try {
      const target = sessionStorage.getItem(playAfterSwitch);
      if (!target) return;
      sessionStorage.removeItem(playAfterSwitch);
      if (grid && !covered && active && target === key) setPlayingKey(key);
    } catch { /* Session storage is optional. */ }
  }, [tabbed]);

  useHotkeys(event => {
    if (!grid || !active || !matchesShortcut(event, "playPause")) return;
    event.preventDefault();
    if (!event.repeat) setPlayingKey(prev => prev === key ? undefined : key);
  });

  const controls = tabbed && <ProjectTabs toolsRef={setPlayerToolsHost} tabs={tabs} activeKey={picked ?? key} grid={grid} fromGrid={saved.fromGrid}
    available={[...catalog.values()]}
    onSelect={tab => select(tab, grid)}
    onClose={close}
    onReorder={(from, to) => {
      const ordered = reorderTabs(tabs, from, to);
      change({ ...session, tabs: ordered, visible: gridTabs(ordered, key, []).map(t => t.key) });
    }}
    onGrid={() => active && select(active, !grid)}
    onProjects={action => {
      if (holdForDictation()) return;
      leavingForLibrary();
      void navigate("/", { state: { newProject: action === "new" } });
    }} />;
  // Only the tab controls and grid come and go. Keeping the editor in the same
  // slot preserves its player and project subscription when the preference changes.
  return <>
    {showTabs && controls}
    {speaking && showVoiceNotice && <div className="project-voice-notice" role="status">Finish or cancel dictation before switching projects.</div>}
    <div className={tabbed ? "project-desk-body" : "contents"} data-grid={grid || undefined}>
      <div className={tabbed ? "project-desk-editor" : "contents"}>
        <ProjectDeskContext.Provider value={tabbed ? {
          playerToolsHost: showTabs ? playerToolsHost : null,
          singleProjectMenu: !grid && !showTabs && controls,
          expandGrid: grid ? () => change({ ...session, grid: false, fromGrid: true }) : undefined,
          returnToGrid: !grid && saved.fromGrid && active ? () => select(active, true) : undefined,
          cache, leavingForLibrary, reportStatus,
        } : null}>
          {!closeMissing && left !== key && <ProjectLayout tabbed={tabbed} />}
        </ProjectDeskContext.Provider>
        {tabbed && <div ref={slot} className="project-tab-still" data-tab-cover aria-hidden="true" />}
      </div>
      {grid && <div className="project-grid-stage" data-tauri-drag-region>
        {controls}
        <div className="project-grid" data-count={visible.length} role="group" aria-label="Project previews" data-tauri-drag-region>
          {visible.map(tab => {
            const selected = tab.key === key;
            const choose = () => select(tab, true);
            const expand = () => select(tab, false);
            const previewAspect = tab.offline || tab.head === null || tab.duration === 0 ? null
              : tab.settings && tab.settings.width / tab.settings.height;
            return <section key={tab.key} className="project-monitor" data-selected={selected} aria-label={tab.name}>
              <header>
                <button className="project-monitor-name" type="button" onClick={e => { blurOnPointerClick(e); choose(); }} aria-pressed={selected}
                  title={'Edit ' + tab.name + (tab.device ? ' · ' + deviceName(tab.device) : '')}>
                  <span>{tab.name}</span>
                  {tab.offline ? <small>Offline</small> : <>
                    {hasActiveEdit(tab) && <span className="project-activity-mark" data-state="working" aria-label="Working" />}
                    {!!tab.pendingChanges && <small>{tab.pendingChanges} to review</small>}
                  </>}
                </button>
                <button type="button" className="btn-icon" title={'Expand ' + tab.name} aria-label={'Expand ' + tab.name}
                  onClick={e => { blurOnPointerClick(e); expand(); }}><Icon name="fullscreen" /></button>
                <button type="button" className="project-tab-close" title={`Close ${tab.name}`} aria-label={`Close ${tab.name}`}
                  onClick={() => close(tab)}><Icon name="x" size={12} /></button>
              </header>
              <GridPreview previewAspect={previewAspect} cache={previews.current} projectId={tab.id} device={tab.device} revision={previewRevision(tab)}
                name={tab.name} initialTime={places.get(tab.key)?.time ?? 0} speed={places.get(tab.key)?.speed}
                onSelect={choose} onExpand={expand} playing={playingKey === tab.key}
                onSwitchDevice={!openedElsewhere(tab.id, tab.device) ? undefined : start => {
                  if (start) {
                    try { sessionStorage.setItem(playAfterSwitch, tab.key); }
                    catch { /* Still open the project if storage is unavailable. */ }
                  }
                  choose();
                }}
                onTime={time => {
                  places.set(tab.key, { time, speed: places.get(tab.key)?.speed });
                  if (selected && useProjectStore.getState().current?.id === id) usePlayerStore.getState().setTime(time);
                }}
                onPlaying={value => setPlayingKey(prev => value ? tab.key : prev === tab.key ? undefined : prev)} />
            </section>;
          })}
        </div>
      </div>}
    </div>
  </>;
}
