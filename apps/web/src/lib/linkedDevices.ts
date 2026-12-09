import { useCallback, useEffect, useRef, useState } from "react";
import type { DeviceIdentity, DeviceProjects, FileSend, LinkedDevicesView, ProjectMove } from "@scarlet/shared";
import { errorMessage, IS_DESKTOP, IS_MOCK, localApi, loggedFetch } from "./client";
import { clearRememberedLocalDevice, rememberDevice, rememberedDevice, rememberedLocalDevice, rememberLocalDevice } from "./deviceScope";

const CACHE_KEY = "scarlet.devices.cache.v1";
const CACHE_TTL_MS = 5 * 60_000;

interface CachedDevices {
  view: LinkedDevicesView | null;
  peers: DeviceProjects[];
  at: number;
}

let memoryCache: CachedDevices | null = null;
let localDevice: DeviceIdentity | null = null;
let localDeviceLoaded = false;
let localDeviceRequest: Promise<void> | null = null;
const cacheListeners = new Set<() => void>();

function notifyCacheListeners() {
  for (const listener of cacheListeners) listener();
}

function readCache(): CachedDevices {
  const now = Date.now();
  if (memoryCache && now - memoryCache.at < CACHE_TTL_MS) return memoryCache;
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CachedDevices>;
      if (typeof parsed.at === "number" && now - parsed.at < CACHE_TTL_MS) {
        memoryCache = {
          view: parsed.view ?? null,
          peers: Array.isArray(parsed.peers) ? parsed.peers : [],
          at: parsed.at,
        };
        return memoryCache;
      }
    }
  } catch { /* sessionStorage is optional. */ }
  return { view: null, peers: [], at: 0 };
}

/** Device labels for menus in an open project use the list already fetched by the workspace. */
export function cachedComputer(id?: string): Pick<DeviceIdentity, "name" | "kind"> {
  const view = readCache().view;
  if (id) return view?.peers.find(peer => peer.id === id) ?? rememberedDevice(id);
  return view?.device ?? localDevice ?? rememberedLocalDevice() ?? { name: "This device" };
}

// A poll normally returns identical JSON. Keep that part of the previous snapshot
// so a device heartbeat doesn't redraw every project, skill or style on screen.
function unchanged<T>(before: T, incoming: T | undefined): T {
  return incoming === undefined || before === incoming || JSON.stringify(before) === JSON.stringify(incoming) ? before : incoming;
}

function storeLocalDevice(device: DeviceIdentity | undefined, notify: boolean): boolean {
  if (!device?.name) return false;
  localDeviceLoaded = true;
  rememberLocalDevice(device);
  const next = unchanged(localDevice, device);
  if (next === localDevice) return false;
  localDevice = next;
  if (notify) notifyCacheListeners();
  return true;
}

/** Record this computer's identity from lightweight endpoints so its icon and name never wait on Tailscale. */
export function rememberLocalComputer(device: DeviceIdentity | undefined) {
  storeLocalDevice(device, true);
}

function writeCache({ view, peers }: { view: LinkedDevicesView; peers?: DeviceProjects[] }) {
  const prev = readCache();
  const localChanged = storeLocalDevice(view.device, false);
  // A revoked computer must leave Projects immediately, even if the catalog is stale or unavailable.
  const linked = new Set(view.peers.map(peer => peer.id));
  const catalog = peers ?? prev.peers;
  const visible = catalog.filter(group => linked.has(group.id));
  const next: CachedDevices = {
    view: unchanged(prev.view, view),
    peers: unchanged(prev.peers, visible.length === catalog.length ? catalog : visible),
    at: Date.now(),
  };
  memoryCache = next;
  try { sessionStorage.setItem(CACHE_KEY, JSON.stringify(next)); } catch { /* sessionStorage is optional. */ }
  if (localChanged || next.view !== prev.view || next.peers !== prev.peers) {
    notifyCacheListeners();
  }
}

export function clearDeviceCache() {
  memoryCache = null;
  localDevice = null;
  localDeviceLoaded = false;
  localDeviceRequest = null;
  clearRememberedLocalDevice();
  try { sessionStorage.removeItem(CACHE_KEY); } catch { /* sessionStorage is optional. */ }
}

export async function deviceCall<T>(path:string, method="GET", body?:unknown):Promise<T> {
  const cx=localApi();
  const r=await loggedFetch(cx.url("/devices"+path), {method, headers:{
    authorization:"Bearer "+cx.token,...(body!==undefined&&{"content-type":"application/json"})},body:body===undefined?undefined:JSON.stringify(body)});
  const reply=r.status === 204 ? undefined : await r.json();
  if (!r.ok) throw new Error(reply?.error?.message || "Couldn’t reach the device.");
  return reply as T;
}
export const devicesAvailable = IS_DESKTOP && !IS_MOCK;

/**
 * Reconnect to one of the editor's other computers (every one, with no id): the engine tries it now, brings this
 * computer's own link back up if it dropped, and says where to sign in again if this computer's key expired. Every
 * list of computers and their projects looks again straight after.
 */
export async function reconnectDevice(id?: string) {
  try {
    const view = await deviceCall<LinkedDevicesView>("/reconnect", "POST", id ? { id } : {});
    writeCache({ view });
    return view;
  }
  finally { window.dispatchEvent(new Event("scarlet:device-change")); }
}

/** Decisions belong to this computer, even when Settings is open over a remote project. */
export async function setTailnetPeerApproval(id: string, approved: boolean) {
  try {
    const view = await deviceCall<LinkedDevicesView>("/tailnet-peers", "PUT", { id, approved });
    writeCache({ view });
  } finally {
    window.dispatchEvent(new Event("scarlet:device-change"));
  }
}

function isReconnecting(view: LinkedDevicesView | null, peers: DeviceProjects[]): boolean {
  if (view?.state === "starting" || view?.state === "signingIn") return true;
  if (view?.librarySync?.syncing) return true;
  if (view?.peers.some(p => p.status === "reconnecting")) return true;
  if (peers.some(p => p.status === "reconnecting")) return true;
  return false;
}

// A page and its open panels follow the same computers. Share the timer and request
// until the last reader leaves. Only catalog readers also ask for projects.
type ReportError = (message: string) => void;
const polls = new Map<boolean, ReturnType<typeof pollDevices>>();

function pollDevices(catalog: boolean) {
  const readers = new Set<ReportError>();
  let timer: number | undefined;
  let busy = false, queued = false;
  let error = "";

  async function load() {
    if (!readers.size) return;
    if (busy) { queued = true; return; }
    busy = true;
    const previousError = error;
    window.clearTimeout(timer);
    try {
      const viewReq = deviceCall<LinkedDevicesView>("").then(view => {
        storeLocalDevice(view.device, true);
        view.peers.forEach(rememberDevice);
        return view;
      });
      const [view, projects] = await Promise.all([
        viewReq,
        catalog ? deviceCall<{ devices: DeviceProjects[] }>("/projects?cached=1").catch(() => null) : null,
      ]);
      // A reconnect or device-change supersedes this snapshot and asks for a fresh one.
      if (!readers.size || queued) return;
      const peers = Array.isArray(projects?.devices) ? projects.devices : undefined;
      writeCache({ view, peers });
      error = "";
    } catch (e) {
      if (!queued) error = errorMessage(e);
    } finally {
      busy = false;
      if (error !== previousError) for (const report of readers) report(error);
      if (readers.size) {
        const { view, peers } = readCache();
        const fast = isReconnecting(view, catalog ? peers : []);
        if (queued) { queued = false; void load(); }
        else timer = window.setTimeout(load, fast ? 1500 : catalog ? 10000 : 5000);
      }
    }
  }

  return {
    load,
    subscribe(report: ReportError) {
      readers.add(report);
      report(error);
      if (readers.size === 1) {
        window.addEventListener("scarlet:device-change", load);
        void load();
      }
      return () => {
        readers.delete(report);
        if (readers.size) return;
        window.clearTimeout(timer);
        window.removeEventListener("scarlet:device-change", load);
        polls.delete(catalog);
      };
    },
  };
}

export function useDeviceList(catalog = false) {
  const initial = devicesAvailable ? readCache() : { view: null, peers: [], at: 0 };
  const [view, setView] = useState(initial.view);
  const [peers, setPeers] = useState<DeviceProjects[]>(catalog ? initial.peers : []);
  const [error, setError] = useState("");
  const refresh = useCallback(() => { void polls.get(catalog)?.load(); }, [catalog]);

  useEffect(() => {
    if (!devicesAvailable) return;
    const sync = () => {
      const cached = readCache();
      setView(cached.view);
      if (catalog) setPeers(cached.peers);
    };
    cacheListeners.add(sync);
    // Another reader may have published a snapshot between render and subscription.
    sync();
    let poll = polls.get(catalog);
    if (!poll) polls.set(catalog, poll = pollDevices(catalog));
    const unsubscribe = poll.subscribe(setError);
    return () => { cacheListeners.delete(sync); unsubscribe(); };
  }, [catalog]);
  return { view, peers, refresh, error };
}

/** Reactive identity of this computer (name and hardware kind), loading immediately via /devices/self when needed. */
export function useLocalComputer(): Pick<DeviceIdentity, "name" | "kind"> {
  const [device, setDevice] = useState<Pick<DeviceIdentity, "name" | "kind">>(() => cachedComputer());
  useEffect(() => {
    const sync = () => setDevice(prev => unchanged(prev, cachedComputer()));
    cacheListeners.add(sync);
    sync();
    if (devicesAvailable && !localDeviceLoaded && !readCache().view?.device) {
      localDeviceRequest ??= deviceCall<DeviceIdentity>("/self")
        .then(found => { storeLocalDevice(found, true); })
        .catch(() => {})
        .finally(() => { localDeviceRequest = null; });
    }
    return () => { cacheListeners.delete(sync); };
  }, []);
  return device;
}
/** Files in transit to or from this computer. `arrived` is called when a transfer ends or is cancelled. */
export function useFileSends(on = true, arrived?: () => void) {
  const [sends, setSends] = useState<FileSend[]>([]);
  const told = useRef(arrived);
  told.current = arrived;
  useEffect(() => {
    if (!devicesAvailable || !on) {
      setSends(prev => prev.length ? [] : prev);
      return;
    }
    let live = true, timer = 0, seq = 0, current: FileSend[] = [];
    const apply = (next: FileSend[]) => {
      setSends(next);
      if (current.some(prev => !next.some(s => s.id === prev.id && s.source === prev.source))) told.current?.();
      current = next;
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => void read(), current.length ? 600 : 5000);
    };
    const read = async () => {
      clearTimeout(timer);
      const req = ++seq;
      const next = await deviceCall<{ sends: FileSend[] }>("/sends").then(r => r.sends, () => undefined);
      if (!live || req !== seq) return;
      if (next) apply(next);
      schedule();
    };
    const onChange = (event: Event) => {
      const detail = event instanceof CustomEvent && Array.isArray(event.detail) ? (event.detail as FileSend[]) : undefined;
      if (detail) {
        // Supersede any older poll in flight so it cannot overwrite the fresher list returned by POST/PUT/DELETE.
        ++seq;
        // Send mutations can return just outbound jobs. Keep the incoming jobs from the latest poll.
        apply(detail.some(send => send.source) ? detail : [...detail, ...current.filter(send => send.source)]);
        schedule();
      } else {
        void read();
      }
    };
    void read();
    const wake = () => void read();
    window.addEventListener("scarlet:file-sends", onChange);
    window.addEventListener("scarlet:reconnected", wake);
    window.addEventListener("scarlet:device-change", wake);
    return () => {
      live = false;
      clearTimeout(timer);
      window.removeEventListener("scarlet:file-sends", onChange);
      window.removeEventListener("scarlet:reconnected", wake);
      window.removeEventListener("scarlet:device-change", wake);
    };
  }, [on]);
  return sends;
}
/** Start, pause, carry on with or cancel a send. Every place that shows them looks again at once. */
export async function changeFileSend(method: "POST" | "PUT" | "DELETE", id = "", body?: unknown, source?: string) {
  let sends: FileSend[] | undefined;
  try {
    const path = source ? `/receive/${encodeURIComponent(source)}/${encodeURIComponent(id)}` : "/sends" + (id && "/" + encodeURIComponent(id));
    const reply = await deviceCall<{ sends?: FileSend[] }>(path, method, body);
    if (Array.isArray(reply?.sends)) sends = reply.sends;
  } finally {
    window.dispatchEvent(new CustomEvent("scarlet:file-sends", { detail: sends }));
  }
}
export function useProjectMoves(sources: string[], completed:()=>void) {
  const [moves,setMoves]=useState<(ProjectMove & {source:string})[]>([]);
  const [refresh,setRefresh]=useState(0);
  const sourcesKey=sources.join(",");
  useEffect(()=>{
    if(!devicesAvailable || !sourcesKey) return;
    let live=true, timer=0;
    const bySource = new Map<string, (ProjectMove & {source:string})[]>();
    const read=async()=>{
      clearTimeout(timer);
      const list = sourcesKey.split(",");
      await Promise.all(list.map(async source=>{
        try {
          const rows = (await deviceCall<{moves:ProjectMove[]}>("/moves/"+source)).moves.map(m=>({...m,source}));
          bySource.set(source, rows);
        } catch {
          // Preserve last known moves for this source across transient disconnects.
        }
      }));
      if (!live) return;
      const next = list.flatMap(source => bySource.get(source) ?? []);
      setMoves(next);
      timer=window.setTimeout(read,next.some(m=>m.state==="copying"||m.state==="finishing")?600:5000);
    };
    const wake = () => void read();
    void read();
    window.addEventListener("scarlet:reconnected", wake);
    window.addEventListener("scarlet:device-change", wake);
    return ()=>{
      live=false;
      clearTimeout(timer);
      window.removeEventListener("scarlet:reconnected", wake);
      window.removeEventListener("scarlet:device-change", wake);
    };
  },[sourcesKey,refresh]);
  const done=moves.filter(m=>m.state==="done").map(m=>m.id).join(",");
  useEffect(()=>{ if (done) completed(); },[done,completed]);
  const reload = useCallback(() => setRefresh(n => n + 1), []);
  return { moves, reload };
}

