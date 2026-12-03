import { useCallback, useEffect, useState } from "react";
import type { DeviceProjects, LinkedDevicesView, ProjectMove } from "@scarlet/shared";
import { errorMessage, IS_DESKTOP, IS_MOCK, localApi, loggedFetch } from "./client";
import { rememberDevice } from "./deviceScope";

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
  try { return await deviceCall<LinkedDevicesView>("/reconnect", "POST", id ? { id } : {}); }
  finally { window.dispatchEvent(new Event("scarlet:device-change")); }
}

export function useDeviceList(catalog = false) {
  const [view,setView]=useState<LinkedDevicesView|null>(null);
  const [peers,setPeers]=useState<DeviceProjects[]>([]);
  const [error,setError]=useState("");
  const [revision,setRevision]=useState(0);
  const refresh=useCallback(()=>setRevision(n=>n+1),[]);
  useEffect(()=>{
    if(!devicesAvailable) return;
    let live=true, busy=false, queued=false;
    async function load() {
      if (busy) { queued=true; return; }
      busy=true;
      try {
        const v=await deviceCall<LinkedDevicesView>("");
        if (!live) return;
        setView(v); v.peers.forEach(rememberDevice);
        if(catalog) {
          const p=v.peers.length ? (await deviceCall<{devices:DeviceProjects[]}>("/projects")).devices : [];
          if(live) setPeers(p);
        }
        if(live) setError("");
      } catch(e) { if(live) setError(errorMessage(e)); }
      finally {
        busy=false;
        if (queued && live) { queued=false; void load(); }
      }
    }
    void load();
    const timer=window.setInterval(load,catalog?8000:5000);
    window.addEventListener("scarlet:device-change",load);
    return ()=>{ live=false; clearInterval(timer); window.removeEventListener("scarlet:device-change",load); };
  },[catalog,revision]);
  return {view,peers,refresh,error};
}
export function useProjectMoves(sources: string[], completed:()=>void) {
  const [moves,setMoves]=useState<(ProjectMove & {source:string})[]>([]);
  const [refresh,setRefresh]=useState(0);
  const sourcesKey=sources.join(",");
  useEffect(()=>{
    if(!devicesAvailable || !sourcesKey) return;
    let live=true, timer=0;
    const read=async()=>{
      const groups=await Promise.all(sourcesKey.split(",").map(async source=>{
        try {
          return (await deviceCall<{moves:ProjectMove[]}>("/moves/"+source)).moves.map(m=>({...m,source}));
        } catch { return []; }
      }));
      if (!live) return;
      const next=groups.flat();
      setMoves(next);
      timer=window.setTimeout(read,next.some(m=>m.state==="copying"||m.state==="finishing")?600:5000);
    };
    void read(); return ()=>{ live=false; clearTimeout(timer); };
  },[sourcesKey,refresh]);
  const done=moves.filter(m=>m.state==="done").map(m=>m.id).join(",");
  useEffect(()=>{ if (done) completed(); },[done,completed]);
  return {moves,reload:()=>setRefresh(n=>n+1)};
}

