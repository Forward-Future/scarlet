import { useState } from "react";
import { deviceCall, devicesAvailable, useDeviceList } from "../../lib/linkedDevices";
import { errorMessage } from "../../lib/client";
import { Field, InlineError, Toggle } from "../ui/primitives";

export function LinkedDevicesSettings() {
  const {view,refresh,error:readError}=useDeviceList();
  const [invite,setInvite]=useState<{code:string;until:number}|null>(null);
  const [pairing,setPairing]=useState(false);
  const [address,setAddress]=useState(""), [code,setCode]=useState("");
  const [error,setError]=useState(""), [busy,setBusy]=useState(false);
  if (!devicesAvailable) return null;
  async function run(action:()=>Promise<void>) {
    setBusy(true); setError("");
    try { await action(); refresh(); window.dispatchEvent(new Event("scarlet:device-change")); }
    catch(e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  return <section className="card p-5 linked-settings" aria-labelledby="linked-heading">
    <div className="flex items-center justify-between gap-4">
      <div><h2 id="linked-heading" className="text-[15px] font-semibold">Linked devices</h2>
        <p className="mt-1 text-xs text-muted">Open projects from your other computers and share skills, style guides, LUTs and transitions.</p></div>
      <Toggle label="Allow connections from my other devices" checked={view?.enabled ?? false} disabled={busy||!view}
        onChange={v=>void run(async()=>{await deviceCall("","PUT",{enabled:v});setInvite(null);setPairing(false);})} />
    </div>
    {view?.enabled && <>
      <div className="linked-setting-row"><span><strong>{view.device.name}</strong><small>{view.device.addresses.join(" · ")||"Connect to Wi-Fi or Tailscale to show an address."}</small></span>
        <button className="btn-ghost" disabled={busy} onClick={()=>void run(async()=>setInvite(await deviceCall("/invite","POST")))}>Get pairing code</button></div>
      {invite && invite.until>Date.now() && <div className="linked-code"><span>Enter this code on your other device within five minutes.</span><code>{invite.code}</code></div>}
      {view.peers.map(p=><div className="linked-setting-row" key={p.id}><span>{p.name}</span><button className="btn-quiet" disabled={busy}
        onClick={()=>void run(async()=>{await deviceCall("/peers/"+p.id,"DELETE");})}>Unlink</button></div>)}
      {!pairing ? <button className="btn-ghost mt-3" onClick={()=>setPairing(true)}>Link a device…</button> :
      <form className="linked-pair" onSubmit={e=>{e.preventDefault();void run(async()=>{await deviceCall("/pair","POST",{address:address.trim(),code:code.trim()});setPairing(false);setCode("");setAddress("");});}}>
        {view.nearby.length>0 && <div className="flex gap-2 items-center"><small>Nearby</small>{view.nearby.map(d=><button key={d.id} className="btn-quiet" type="button"
          onClick={()=>setAddress(d.addresses[0]??"")}>{d.name}</button>)}</div>}
        <Field label="Other device’s address" htmlFor="link-address"><input className="field" id="link-address" value={address} autoComplete="off"
          placeholder="192.168.1.10:43872" onChange={e=>setAddress(e.target.value)} /></Field>
        <Field label="Pairing code" htmlFor="link-code"><input className="field" id="link-code" value={code} autoComplete="off" spellCheck={false} onChange={e=>setCode(e.target.value)} /></Field>
        <div className="flex gap-2"><button className="btn-primary" disabled={!address.trim()||!code.trim()||busy}>Link device</button>
          <button className="btn-ghost" type="button" disabled={busy} onClick={()=>setPairing(false)}>Cancel</button></div>
      </form>}
    </>}
    <InlineError>{error||readError}</InlineError>
  </section>;
}

