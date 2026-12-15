import { ManageServer, ServerSetup } from "./ScarletServer";
import { trackSave } from "../../lib/pendingSaves";
import { useEffect, useState } from "react";
import { formatComputerProvidersLine, summarizeComputerProviders, type AgentHost, type LinkedComputer, type TailnetPeer } from "@scarlet/shared";
import { peerStatus } from "../../lib/deviceScope";
import { clientForDevice, errorMessage } from "../../lib/client";
import { desktop, isDesktop } from "../../lib/desktop";
import { plural, relTime } from "../../lib/format";
import { deviceCall, devicesAvailable, setTailnetPeerApproval, useDeviceList } from "../../lib/linkedDevices";
import { ConfirmDialog, ErrorState, InlineError, Loading, Toggle } from "../ui/primitives";
import { ComputerIcon } from "../ui/ComputerIcon";
import { SyncStatus } from "../ui/SyncStatus";
import { ReconnectButton } from "./ReconnectButton";

function ComputersMark() {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden>
    <rect x="2" y="3.5" width="14" height="10" rx="1.6" />
    <path d="M6.5 17.5h5M9 13.5v4" strokeLinecap="round" />
    <rect x="13" y="10" width="9" height="6.5" rx="1.2" fill="var(--color-panel)" />
    <path d="M11.5 19h12" strokeLinecap="round" />
  </svg>;
}

function computerLine(peer: LinkedComputer) {
  const status = peerStatus(peer);
  if (status === "reconnecting") return "Reconnecting…";
  if (status === "offline") return "Offline" + (peer.lastSeen ? ` · last seen ${relTime(peer.lastSeen)}` : "");
  return "Connected" + (peer.projects !== undefined ? ` · ${plural(peer.projects, "project")}` : "");
}

function TailnetAccessRow({ peer, busy }: { peer: TailnetPeer; busy: boolean }) {
  const [confirming, setConfirming] = useState(false);
  const action = peer.approved ? "Revoke access" : "Approve";
  return <div className="linked-setting-row">
    <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <strong className="block"><ComputerIcon device={peer} size={16} /><bdi>{peer.name}</bdi></strong>
      <small>{peer.approved ? "Approved" : "Not approved"}{!peer.online && " · Offline"} · Tailscale ID <bdi>{peer.id}</bdi></small>
    </div>
    <button type="button" className="btn-quiet text-[12px] py-1 px-2 -mr-2" disabled={busy}
      aria-label={`${action} ${peer.name} (${peer.id})`} onClick={() => setConfirming(true)}>{action}</button>
    {confirming && <ConfirmDialog open danger={peer.approved} onClose={() => setConfirming(false)}
      title={peer.approved ? "Revoke access?" : "Approve this computer?"} confirmLabel={action}
      body={<>
        <p className="text-fg mb-2"><bdi>{peer.name}</bdi> · Tailscale ID <bdi>{peer.id}</bdi></p>
        {peer.approved
          ? "This ends the connection. Neither computer will be able to open the other’s projects."
          : "Check that this ID matches the one under This computer in Settings › Linked computers on the other computer. Once connected, it can open and edit your projects and sync your library."}
      </>}
      onConfirm={() => setTailnetPeerApproval(peer.id, !peer.approved)} />}
  </div>;
}

/**
 * Settings → Linked computers → Your other computers (the editor's design of 2026-12-01: one sign-in on each computer, nothing
 * else). Sign in opens Tailscale's page in the browser; every computer signed in to the same account shows up here by
 * itself, and its projects in the Projects list. Built like the YouTube card in Connectors. A computer that goes offline
 * stays listed, with Reconnect, until it is removed or this one signs out, even while this computer's own link is down.
 */
export function LinkedDevicesSettings() {
  const { view, error: readError, refresh } = useDeviceList();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<LinkedComputer | null>(null);
  const [peerHosts, setPeerHosts] = useState<Record<string, AgentHost[]>>({});
  const waiting = view?.state === "signingIn" || view?.state === "starting";
  const onlinePeerIds = (view?.peers ?? []).filter(p => peerStatus(p) === "online").map(p => p.id).sort().join(",");
  useEffect(() => {
    if (!onlinePeerIds) return;
    let active = true;
    const ids = onlinePeerIds.split(",").filter(Boolean);
    for (const id of ids) {
      void clientForDevice(id).hosts?.().then((res) => {
        if (active && Array.isArray(res?.hosts)) {
          setPeerHosts((prev) => ({ ...prev, [id]: res.hosts }));
        }
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [onlinePeerIds]);
  // Unchanged device polls leave the page alone. Keep the relative time on offline rows current.
  const showAge = view?.peers.some(peer => peer.lastSeen && peerStatus(peer) === "offline");
  const [, setMinute] = useState(0);
  useEffect(() => {
    if (!showAge) return;
    const timer = window.setInterval(() => setMinute(n => n + 1), 60_000);
    return () => window.clearInterval(timer);
  }, [showAge]);
  if (!devicesAvailable || view?.state === "unavailable") return null;
  if (!view) return readError
    ? <ErrorState title="Couldn’t load linked computers" body={readError} onRetry={refresh} />
    : <Loading label="Loading linked computers…" />;

  async function run(action: () => Promise<void>) {
    setBusy(true); setError("");
    try { await action(); window.dispatchEvent(new Event("scarlet:device-change")); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  const signIn = () => run(async () => {
    const next = await deviceCall<typeof view>("/sign-in", "POST");
    if (next.authURL) await desktop.openUrl(next.authURL);
  });
  const signOut = () => run(async () => { await deviceCall("/sign-out", "POST"); });
  // Stay awake (on by default): the desktop app holds off idle sleep while this computer is linked to another.
  const setStayAwake = (on: boolean) => run(async () => {
    await trackSave(deviceCall("/stay-awake", "PUT", { on }));
    if (isDesktop()) await desktop.stayAwakeRefresh();
  });
  const tailnetPeers = view.state === "on" ? view.tailnetPeers : undefined;
  const quiet = "btn-quiet text-[12px] py-1 px-2";
  const dot = view.state === "on" ? "bg-ok" : waiting ? "bg-fg pulse" : "bg-dim";
  const status = view.state === "on"
    ? view.account
      ? <>Signed in to Tailscale as <span className="text-fg [overflow-wrap:anywhere]">{view.account}</span></>
      : "Signed in to Tailscale"
    : view.state === "signingIn" ? "Finish signing in to Tailscale in your browser…"
    : view.state === "starting" ? "Connecting to Tailscale…"
    : "Not signed in";

  return <section id="linked-settings" className="card transcription-preferences linked-settings" aria-labelledby="linked-heading">
    <div className="transcription-header">
      <div className="transcription-heading">
        <span className="transcription-glyph"><ComputersMark /></span>
        <div><h2 id="linked-heading">Your other computers</h2>
          <p>Open and edit your projects from any of your computers, at home or away. {tailnetPeers
            ? "Computers signed in with the same Tailscale account connect automatically."
            : "Sign in with the same Tailscale account on each one."}</p></div>
      </div>
      {(view.state === "off" || waiting) && <div className="flex items-center gap-2 shrink-0">
        {view.state === "off" && <button type="button" className="btn-primary" disabled={busy} onClick={() => void signIn()}>Sign in</button>}
        {waiting && <button type="button" className="btn-ghost" disabled={busy} onClick={() => void signOut()}>Cancel</button>}
      </div>}
    </div>
    {(view.state === "on" || view.peers.length > 0) && <div className="linked-computers">
      <div className="linked-setting-row">
        <div className="flex items-center gap-3 min-w-0">
          <span className={`size-2 rounded-full shrink-0 ${view.state === "on" ? "bg-ok" : "bg-dim"}`} aria-hidden />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <strong className="block"><ComputerIcon device={view.device} size={16} />{view.device.name}</strong>
            <small>{view.state === "on" ? "Connected" : "Not connected"} · This computer{view.state === "on" && view.tailnetNodeId && <> · Tailscale ID <bdi>{view.tailnetNodeId}</bdi></>}</small>
          </span>
        </div>
      </div>
      {view.peers.map(peer => {
        const peerState = peerStatus(peer);
        const peerDot = peerState === "online" ? "bg-ok" : peerState === "reconnecting" ? "bg-warn pulse" : "bg-bad";
        const hostList = peerState === "online" ? peerHosts[peer.id] : undefined;
        const providerSummary = hostList ? summarizeComputerProviders(hostList) : null;
        const providerLine = providerSummary?.hasScannedOnlineHost ? formatComputerProvidersLine(providerSummary.providers) : null;
        return <div key={peer.id} className={`linked-setting-row${peerState === "offline" ? " is-offline" : ""}`}>
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <span className={`size-2 rounded-full shrink-0 ${peerDot}`} aria-hidden />
            <span className="min-w-0">
              <strong className="block [overflow-wrap:anywhere]"><ComputerIcon device={peer} size={16} />{peer.name}</strong>
              <small>
                {computerLine(peer)}
                {providerLine?.signedOutText && (
                  <>
                    {" · "}
                    <span className="text-warn" title={providerLine.signedInText ? `${providerLine.signedInText} signed in · ${providerLine.signedOutText}` : providerLine.signedOutText}>
                      {providerLine.signedOutText}
                    </span>
                  </>
                )}
              </small>
            </span>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1 min-w-0 max-w-full -mr-2">
            {peerState === "offline" && <ReconnectButton device={peer.id} name={peer.name} className={quiet} />}
            <button type="button" className={quiet} disabled={busy} onClick={() => setRemoving(peer)}>Remove</button>
          </div>
          {peer.managedServer && peerState === "online" && <ManageServer peer={peer} />}
        </div>;
      })}
      {!!tailnetPeers?.length && <section aria-labelledby="tailnet-heading">
        <div className="linked-setting-row">
          <div>
            <h3 id="tailnet-heading" className="font-medium">Other computers on your Tailscale network</h3>
            <small>To connect, approve each computer in Settings › Linked computers on the other computer.</small>
          </div>
        </div>
        {/* A change of identity or approval closes any pending confirmation. */}
        {tailnetPeers.map(peer => <TailnetAccessRow key={`${peer.id}:${peer.approved}`} peer={peer} busy={busy} />)}
      </section>}
      {view.state === "on" && !view.peers.length && !tailnetPeers?.length && <p className="linked-hint">Now sign in on your other computers with the same Tailscale account. They’ll show up here by themselves.</p>}
      {view.state === "on" && view.peers.length > 0 && <div className="linked-setting-row linked-sync-row">
        <div className="min-w-0 flex-1">
          <strong>Synced automatically</strong>
          <small>Styles, skills, custom transitions, and LUTs sync across your computers. Projects, media, and sign-ins stay on each one.</small>
          <small>Task models sync across computers on the same Tailscale account. Check their sync status in Models &amp; accounts.</small>
        </div>
        <SyncStatus query={{ devices: view, syncedLabel: "Library up to date" }} />
      </div>}
      {view.state === "on" && <div className="linked-awake-row">
        <div className="min-w-0 flex-1">
          <strong>Stay awake for your other computers</strong>
          <small>Keeps this computer from going to sleep by itself while it’s locked or idle, so your other computers can still reach its projects. The screen still locks and turns off.</small>
        </div>
        <Toggle checked={view.stayAwake !== false} disabled={busy} label="Stay awake for your other computers" onChange={on => void setStayAwake(on)} />
      </div>}
    </div>}
    <ServerSetup account={view.account} connected={view.state === "on"} peers={view.peers} />
    {(error || view.error || readError) && <div className="px-5 pb-3.5"><InlineError>{error || view.error || readError}</InlineError></div>}
    <div className="linked-footer" role="status">
      <div className="flex items-center gap-2.5 min-w-0">
        <span className={`size-2 rounded-full shrink-0 ${dot}`} aria-hidden />
        <span className="min-w-0">{status}</span>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {view.state === "off" && <span className="text-dim">Uses a free Tailscale account</span>}
        {view.state === "on" && <button type="button" className={`${quiet} -mr-2`} disabled={busy} onClick={() => void signOut()}>Sign out</button>}
      </div>
    </div>
    {removing && <ConfirmDialog open danger onClose={() => setRemoving(null)} title={`Remove ${removing.name}?`} confirmLabel="Remove"
      body="It won’t reach your projects here, and its projects leave your list. To link it again, sign out and back in on it."
      onConfirm={() => run(async () => { await trackSave(deviceCall("/peers/" + removing.id, "DELETE")); setRemoving(null); })} />}
  </section>;
}
