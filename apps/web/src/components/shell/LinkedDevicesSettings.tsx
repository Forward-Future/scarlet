import { ManageServerModal, ServerSetupModal } from "./ScarletServer";
import { trackSave } from "../../lib/pendingSaves";
import { useEffect, useState } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { formatComputerProvidersLine, summarizeComputerProviders, type AgentHost, type LinkedComputer, type TailnetPeer } from "@scarlet/shared";
import { peerStatus } from "../../lib/deviceScope";
import { clientForDevice, errorMessage } from "../../lib/client";
import { desktop, isDesktop } from "../../lib/desktop";
import { plural, relTime } from "../../lib/format";
import { deviceCall, devicesAvailable, setTailnetPeerApproval, useDeviceList } from "../../lib/linkedDevices";
import { ConfirmDialog, ErrorState, Icon, InlineError, Loading, Toggle } from "../ui/primitives";
import { ComputerIcon } from "../ui/ComputerIcon";
import { Dropdown, MenuItem } from "./Dropdown";
import { ReconnectButton } from "./ReconnectButton";

function ComputersMark() {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden>
    <rect x="2" y="3.5" width="14" height="10" rx="1.6" />
    <path d="M6.5 17.5h5M9 13.5v4" strokeLinecap="round" />
    <rect x="13" y="10" width="9" height="6.5" rx="1.2" fill="var(--color-bg)" />
    <path d="M11.5 19h12" strokeLinecap="round" />
  </svg>;
}

function computerLine(peer: LinkedComputer) {
  const status = peerStatus(peer);
  if (status === "reconnecting") return "Reconnecting…";
  if (status === "offline") return "Offline" + (peer.lastSeen ? ` · last seen ${relTime(peer.lastSeen)}` : "");
  if (peer.managedServer) {
    return "Scarlet Server" + (peer.projects ? ` · ${plural(peer.projects, "project")}` : "");
  }
  if (peer.projects === undefined) return "Connected";
  return peer.projects === 0 ? "No projects" : plural(peer.projects, "project");
}

function TailnetAccessRow({ peer, busy }: { peer: TailnetPeer; busy: boolean }) {
  const [confirming, setConfirming] = useState(false);
  const action = peer.approved ? "Revoke access" : "Approve";
  return <div className="linked-setting-row">
    <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <strong><ComputerIcon device={peer} size={15} /><bdi>{peer.name}</bdi></strong>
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
 * Settings → Linked computers (one Tailscale sign-in on each computer). Signed out shows the intro and Sign in;
 * once linked, the page collapses to a compact Tailscale bar, clean computer rows with Manage / Reconnect / ⋯,
 * one Stay awake toggle, and a quiet sync footnote. Setting up or managing a Scarlet Server opens in a dialog.
 */
export function LinkedDevicesSettings() {
  const inRouter = useInRouterContext();
  const { view, error: readError, refresh } = useDeviceList();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<LinkedComputer | null>(null);
  const [addServerOpen, setAddServerOpen] = useState(false);
  const [managingId, setManagingId] = useState<string | null>(null);
  const [peerHosts, setPeerHosts] = useState<Record<string, AgentHost[]>>({});
  const waiting = view?.state === "signingIn" || view?.state === "starting";
  const onlinePeerIds = (view?.peers ?? []).filter(p => peerStatus(p) === "online").map(p => p.id).sort().join(",");
  useEffect(() => {
    if (!onlinePeerIds) return;
    let active = true;
    const ids = onlinePeerIds.split(",").filter(Boolean);
    const asking = new Set<string>();
    const read = () => {
      if (document.hidden) return;
      for (const id of ids) {
        if (asking.has(id)) continue;
        asking.add(id);
        void clientForDevice(id).hosts?.().then((res) => {
          if (active && Array.isArray(res?.hosts)) {
            setPeerHosts((prev) => ({ ...prev, [id]: res.hosts }));
          }
        }).catch(() => {}).finally(() => asking.delete(id));
      }
    };
    read();
    // The editor signs in over there with this page open, and comes back to it.
    const timer = window.setInterval(read, 30_000);
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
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
  const showList = view.state === "on" || view.peers.length > 0;
  // Its dialog says so itself while the server is away, as it is during the restart asked for there.
  const managingPeer = view.peers.find(p => p.id === managingId) ?? null;

  if (!showList) {
    const signedOutStatus = view.state === "signingIn" ? "Finish signing in to Tailscale in your browser…"
      : view.state === "starting" ? "Connecting to Tailscale…"
      : "Not signed in";
    return (
      <section id="linked-settings" className="card transcription-preferences linked-settings" aria-labelledby="linked-heading">
        <div className="transcription-header">
          <div className="transcription-heading">
            <span className="transcription-glyph"><ComputersMark /></span>
            <div>
              <h2 id="linked-heading">Your other computers</h2>
              <p>Open and edit your projects from any of your computers, at home or away. Sign in with the same Tailscale account on each one.</p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {view.state === "off" && <button type="button" className="btn-primary" disabled={busy} onClick={() => void signIn()}>Sign in</button>}
            {/* It forgets every linked computer, which Cancel doesn't say. */}
            {waiting && <button type="button" className="btn-ghost" disabled={busy} onClick={() => void signOut()}>{view.unlistedPeers ? "Sign out" : "Cancel"}</button>}
          </div>
        </div>
        <div className="linked-signed-out-status" role="status">
          <span className={`size-2 rounded-full shrink-0 ${dot}`} aria-hidden />
          <span>{signedOutStatus}</span>
          {view.state === "off" && <span className="text-dim">· Uses a free Tailscale account</span>}
        </div>
        {(error || view.error || readError) && <InlineError>{error || view.error || readError}</InlineError>}
      </section>
    );
  }

  const accountStatus = view.state === "on"
    ? view.account
      ? <>Tailscale · <span className="text-fg font-medium [overflow-wrap:anywhere]">{view.account}</span></>
      : "Signed in to Tailscale"
    : view.state === "signingIn" ? "Finish signing in to Tailscale in your browser…"
    : view.state === "starting" ? "Connecting to Tailscale…"
    : "Not signed in";

  return (
    <>
      <section id="linked-settings" className="card linked-sheet" aria-label="Linked computers">
        <div className="linked-account-bar">
          <div className="linked-account-status" role="status">
            <span className={`size-2 rounded-full shrink-0 ${dot}`} aria-hidden />
            <span className="min-w-0">{accountStatus}</span>
          </div>
          <div className="linked-account-actions">
            {view.state === "on" && (
              <button type="button" className="btn-ghost linked-add-server-btn" disabled={busy} onClick={() => setAddServerOpen(true)}>
                <Icon name="plus" size={11} />Add server
              </button>
            )}
            {view.state === "off"
              ? <button type="button" className="btn-primary" disabled={busy} onClick={() => void signIn()}>Sign in</button>
              : <button type="button" className={`${quiet} -mr-2`} disabled={busy} onClick={() => void signOut()}>Sign out</button>}
          </div>
        </div>

        <div className="linked-computers">
          <div className="linked-setting-row">
            <div className="flex items-center gap-3 min-w-0">
              <span className={`size-2 rounded-full shrink-0 ${view.state === "on" ? "bg-ok" : "bg-dim"}`} aria-hidden />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <strong><ComputerIcon device={view.device} size={15} />{view.device.name}</strong>
                <small>
                  {view.state === "on" ? "This computer" : "Not connected · This computer"}
                  {view.state === "on" && view.tailnetNodeId && <> · Tailscale ID <bdi>{view.tailnetNodeId}</bdi></>}
                </small>
              </span>
            </div>
          </div>

          {view.peers.map(peer => {
            const peerState = peerStatus(peer);
            const peerDot = peerState === "online" ? "bg-ok" : peerState === "reconnecting" ? "bg-warn pulse" : "bg-bad";
            const hostList = peerState === "online" ? peerHosts[peer.id] : undefined;
            const providerSummary = hostList ? summarizeComputerProviders(hostList) : null;
            const providerLine = providerSummary?.hasScannedOnlineHost ? formatComputerProvidersLine(providerSummary.providers) : null;
            const canManage = Boolean(peer.managedServer && peerState === "online");
            const peerIconDevice = peer.managedServer && !peer.kind ? { ...peer, kind: "server" as const } : peer;
            return (
              <div key={peer.id} className={`linked-setting-row${peerState === "offline" ? " is-offline" : ""}`}>
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <span className={`size-2 rounded-full shrink-0 ${peerDot}`} aria-hidden />
                  <span className="min-w-0">
                    <strong className="[overflow-wrap:anywhere]"><ComputerIcon device={peerIconDevice} size={15} />{peer.name}</strong>
                    <small>
                      {computerLine(peer)}
                      {providerLine?.signedOutText && (
                        <>
                          {" · "}
                          <span className={providerSummary?.signedInProviders.length === 0 ? "text-warn" : "text-muted"} title={providerLine.signedInText ? `${providerLine.signedInText} signed in · ${providerLine.signedOutText}` : providerLine.signedOutText}>
                            {providerLine.signedOutText}
                          </span>
                        </>
                      )}
                    </small>
                  </span>
                </div>
                <div className="linked-row-actions">
                  {canManage && (
                    <button type="button" className={quiet} onClick={() => setManagingId(peer.id)}>Manage</button>
                  )}
                  {peerState === "offline" && (
                    <ReconnectButton device={peer.id} name={peer.name} className="btn-ghost linked-reconnect-btn" />
                  )}
                  <Dropdown
                    floating
                    align="right"
                    width={176}
                    label={`More options for ${peer.name}`}
                    triggerClass="btn-icon linked-more-btn"
                    button={<Icon name="more" size={14} />}
                  >
                    {close => (
                      <>
                        {canManage && (
                          <MenuItem onClick={() => { close(); setManagingId(peer.id); }}>Manage server…</MenuItem>
                        )}
                        <MenuItem danger disabled={busy} onClick={() => { close(); setRemoving(peer); }}>
                          Remove computer…
                        </MenuItem>
                      </>
                    )}
                  </Dropdown>
                </div>
              </div>
            );
          })}

          {!!tailnetPeers?.length && (
            <section className="linked-tailnet-section" aria-labelledby="tailnet-heading">
              <div className="linked-setting-row">
                <div>
                  <h3 id="tailnet-heading" className="font-medium">Other computers on your Tailscale network</h3>
                  <small>To connect, approve each computer in Settings › Linked computers on the other computer.</small>
                </div>
              </div>
              {/* A change of identity or approval closes any pending confirmation. */}
              {tailnetPeers.map(peer => <TailnetAccessRow key={`${peer.id}:${peer.approved}`} peer={peer} busy={busy} />)}
            </section>
          )}

          {view.state === "on" && !view.peers.length && !tailnetPeers?.length && (
            <p className="linked-hint">Now sign in on your other computers with the same Tailscale account. They’ll show up here by themselves.</p>
          )}
        </div>

        {(error || view.error || readError) && <div className="pb-2"><InlineError>{error || view.error || readError}</InlineError></div>}

        <ServerSetupModal
          open={addServerOpen}
          onClose={() => setAddServerOpen(false)}
          account={view.account}
          connected={view.state === "on"}
          peers={view.peers}
        />

        <ManageServerModal peer={managingPeer} onClose={() => setManagingId(null)} />

        {removing && (
          <ConfirmDialog
            open
            danger
            onClose={() => setRemoving(null)}
            title={`Remove ${removing.name}?`}
            confirmLabel="Remove"
            body="It won’t reach your projects here, and its projects leave your list. To link it again, sign out and back in on it."
            onConfirm={() => run(async () => { await trackSave(deviceCall("/peers/" + removing.id, "DELETE")); setRemoving(null); })}
          />
        )}
      </section>

      {view.state === "on" && (
        <section id="linked-stay-awake" className="card linked-awake-section" aria-label="Stay awake when idle">
          <div className="linked-awake-row">
            <div className="min-w-0 flex-1">
              <strong>Stay awake when idle</strong>
              <small>Keeps this computer reachable for your other computers. Your screen still locks.</small>
            </div>
            <Toggle checked={view.stayAwake !== false} disabled={busy} label="Stay awake when idle" onChange={on => void setStayAwake(on)} />
          </div>
        </section>
      )}

      {view.state === "on" && view.peers.length > 0 && (
        <p className="linked-sync-note">
          Styles, skills, transitions, LUTs, and task models sync automatically (check task models in{" "}
          {inRouter ? <Link className="linked-inline-link" to="/settings#models">Models</Link> : "Models"}
          ). Projects, media, and sign-ins stay on each computer.
        </p>
      )}
    </>
  );
}
