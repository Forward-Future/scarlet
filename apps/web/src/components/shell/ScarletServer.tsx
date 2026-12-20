import { useEffect, useState } from "react";
import { create } from "zustand";
import { serverInstallCommand, type LinkedComputer } from "@scarlet/shared";
import { trackSave } from "../../lib/pendingSaves";
import { desktop } from "../../lib/desktop";
import { errorMessage } from "../../lib/client";
import { plural } from "../../lib/format";
import { deviceCall } from "../../lib/linkedDevices";
import { ConfirmDialog, CopyLabel, Icon, InlineError, Modal, Spinner, Toggle } from "../ui/primitives";

type Candidate = { id: string; name: string; ip: string; online: boolean };

// A server can take half an hour to build. The editor may close the setup, or leave the page, and come back meanwhile, so
// each time it opens it says how far that is or how it went.
const useSetup = create<{
  /** The computer it is being built on, while it is: its ID, or an empty one for an SSH destination. */
  installing?: string;
  result?: { id: string; name: string; authURL?: string };
  error?: string;
}>(() => ({}));

export function ServerSetupModal({ open, onClose, connected, peers, account }: {
  open: boolean;
  onClose: () => void;
  connected: boolean;
  peers: LinkedComputer[];
  account?: string;
}) {
  const [list, setList] = useState<Candidate[]>();
  const [notice, setNotice] = useState("");
  const [users, setUsers] = useState<Record<string, string>>({});
  const { installing, result, error } = useSetup();
  const busy = installing !== undefined;
  const userFor = (id: string) => users[id] ?? account?.split("@")[0] ?? "";
  useEffect(() => {
    setList(undefined);
    setNotice("");
    if (!open || !connected) return;
    let active = true;
    let timer: number;
    async function read() {
      try {
        const found = await deviceCall<Candidate[]>("/server-candidates");
        if (active) { setList(found); setNotice(""); }
      } catch (e) {
        if (active) { setList([]); setNotice(errorMessage(e)); }
      }
      if (active) timer = window.setTimeout(read, 15000);
    }
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [open, connected, account]);

  const installCommand = serverInstallCommand(__SCARLET_VERSION__);
  const [host, setHost] = useState("");
  const [copied, setCopied] = useState(false);

  const linked = peers.find(p => p.managedServer && p.online && p.id === result?.id);
  const done = !open && !!linked;
  // Once it is connected, the list says so.
  useEffect(() => { if (done) useSetup.setState({ result: undefined }); }, [done]);

  function close() {
    setCopied(false);
    useSetup.setState({ error: undefined });
    onClose();
  }

  async function install(candidate?: Candidate) {
    useSetup.setState({ installing: candidate?.id ?? "", result: undefined, error: undefined });
    try {
      const reply = await deviceCall<{ id: string; name: string; authURL?: string }>("/install-server", "POST", candidate
        ? { id: candidate.id, ip: candidate.ip, user: userFor(candidate.id).trim() } : { host: host.trim() });
      useSetup.setState({ result: reply });
      if (reply.authURL) await desktop.openUrl(reply.authURL);
      window.dispatchEvent(new Event("scarlet:device-change"));
    } catch (e) { useSetup.setState({ error: errorMessage(e) }); }
    finally { useSetup.setState({ installing: undefined }); }
  }

  return (
    <Modal open={open} onClose={close} title="Set up Scarlet Server" width={520} focusSelf>
      <div className="linked-server-modal-body">
        <p className="text-[12.5px] text-muted">
          Keep projects on a Mac or Ubuntu computer and let it render without a display.
        </p>

        {!connected ? (
          <p className="rounded-lg border border-line/70 bg-bg/45 px-3 py-2 text-[12.5px] text-muted">
            Sign in to Tailscale first.
          </p>
        ) : (
          <div className="grid gap-2">
            <span className="eyebrow">Linux computers on Tailscale</span>
            {!list?.length ? (
              <p className="text-[12.5px] text-muted">{notice || (list
                ? "Sign in to Tailscale on your Linux computer with the same account to see it here."
                : "Looking for computers…")}</p>
            ) : (
              <>
                <div className="linked-server-candidates">
                  {list.map(item => (
                    <div key={item.id} className={`linked-server-candidate${item.online ? "" : " is-offline"}`}>
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        <span className={`size-2 rounded-full shrink-0 ${item.online ? "bg-ok" : "bg-dim"}`} aria-hidden />
                        <div className="min-w-0">
                          <span className="block truncate text-[13px] font-medium text-fg"><bdi>{item.name}</bdi></span>
                          <span className="block text-[11.5px] text-muted tnum">{item.ip}{!item.online && " · Offline"}</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          className="field !w-30 !py-1.5 text-[12px] font-mono"
                          aria-label={"Linux username on " + item.name}
                          placeholder="Linux username"
                          autoCapitalize="none"
                          spellCheck={false}
                          maxLength={64}
                          disabled={busy || !item.online}
                          value={userFor(item.id)}
                          onChange={e => setUsers({ ...users, [item.id]: e.target.value })}
                        />
                        <button
                          type="button"
                          className="btn-primary text-[12.5px]"
                          aria-label={"Install Scarlet on " + item.name}
                          disabled={busy || !item.online || !/^[a-zA-Z0-9_][\w.-]{0,63}$/.test(userFor(item.id).trim())}
                          onClick={() => void install(item)}
                        >
                          {busy && installing === item.id ? "Installing…" : "Install"}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                <p className="text-[11.5px] text-dim">Uses Tailscale SSH or an existing passwordless SSH connection.</p>
              </>
            )}
          </div>
        )}

        <div role="status" className="text-[12.5px] text-muted empty:hidden">
          {busy && "Building Scarlet Server on the other computer. This can take several minutes."}
          {linked ? <p>{linked.name} is connected. Choose it in Work from when starting a project.</p>
            : result && <p>{result.name} is installed. {result.authURL
              ? <button className="btn-quiet text-[12px] py-1 px-2" type="button" onClick={() => void desktop.openUrl(result.authURL!)}>Finish Tailscale sign-in</button>
              : "Waiting for it to connect…"}</p>}
        </div>
        {error && <InlineError>{error}</InlineError>}

        <details className="border-t border-seam pt-3">
          <summary className="fold text-[12.5px] font-medium text-muted hover:text-fg">
            <Icon name="chevron" size={12} />Manual setup (SSH or terminal)
          </summary>
          <div className="mt-3 grid gap-3">
            <div className="grid gap-1.5">
              <label htmlFor="server-ssh" className="label !mb-0">SSH destination</label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  id="server-ssh"
                  className="field min-w-0 flex-1 !py-1.5 text-[12px] font-mono"
                  type="text"
                  placeholder="user@computer or SSH alias"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={host}
                  maxLength={254}
                  disabled={busy}
                  onChange={e => { setHost(e.target.value); useSetup.setState({ result: undefined, error: undefined }); }}
                />
                <button
                  type="button"
                  className="btn-primary shrink-0 text-[12.5px]"
                  aria-label="Install on server"
                  disabled={busy || !connected || !host.trim()}
                  onClick={() => void install()}
                >
                  {busy && !installing ? "Installing…" : "Install"}
                </button>
              </div>
              <p className="text-[11.5px] text-dim">Use an existing SSH connection that works without a password.</p>
            </div>

            <div className="grid gap-1.5">
              <span className="eyebrow">Or run in a terminal on the server</span>
              <div className="linked-server-code-row">
                <code className="linked-server-code">{installCommand}</code>
                <button
                  type="button"
                  className="btn-ghost shrink-0 text-[12px] min-h-7 py-1 px-2.5"
                  onClick={async () => {
                    try { await navigator.clipboard.writeText(installCommand); setCopied(true); }
                    catch { useSetup.setState({ error: "Select the command above to copy it." }); }
                  }}
                >
                  <CopyLabel copied={copied}>Copy</CopyLabel>
                </button>
              </div>
              <p className="text-[11.5px] text-dim leading-relaxed">
                Allow 5 GB free on Ubuntu 24.04 (<code className="font-mono text-muted">sudo apt install python3 git curl cmake build-essential ffmpeg</code>) or Mac with Homebrew (<code className="font-mono text-muted">brew install python cmake ffmpeg</code>).
              </p>
            </div>
          </div>
        </details>
      </div>
    </Modal>
  );
}

const phases = {
  ready: "Running", checking: "Checking for updates", building: "Preparing update",
  waiting: "Waiting for work to finish", restarting: "Restarting", failed: "Update failed",
};
type Status = {
  version: string; automatic: boolean; free: number; phase: keyof typeof phases; available?: string;
  tasks: number; renders: number; transcription: boolean;
};

export function ManageServerModal({ peer, onClose }: { peer: LinkedComputer | null; onClose: () => void }) {
  const [status, setStatus] = useState<Status>();
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const peerId = peer?.id ?? "";
  const path = peerId ? "/server/" + peerId : "";

  useEffect(() => {
    setStatus(undefined);
    setError("");
    setNotice("");
    setConfirm(false);
  }, [peerId]);

  useEffect(() => {
    if (!path || saving) return;
    let active = true;
    let timer: number;
    async function read() {
      try {
        const data = await deviceCall<Status>(path);
        if (active) { setStatus(data); setError(""); setNotice(n => n === "Request sent." ? "" : n); }
      } catch { if (active) setError("Waiting for the server to respond…"); }
      if (active) timer = window.setTimeout(read, 4000);
    }
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [path, saving]);

  if (!peer) return null;

  async function send(action: string) {
    setSaving(true); setNotice("");
    try {
      await trackSave(deviceCall(path, "POST", { action }));
      setNotice(action === "restart" ? "Restart requested. Active work will finish first." : "Request sent.");
      if (action === "manual" || action === "automatic") {
        setStatus(before => before && { ...before, automatic: action === "automatic" });
      }
    } catch (e) { setNotice(errorMessage(e)); }
    finally { setSaving(false); }
  }

  const chipTone = status?.phase === "ready" ? " is-ok" : status?.phase === "failed" ? " is-warn" : "";
  const dotTone = status?.phase === "ready" ? "bg-ok" : status?.phase === "failed" ? "bg-warn" : "bg-dim";
  const headerAction = status ? (
    <span className={`linked-server-chip${chipTone}`}>
      <span className={`size-1.5 rounded-full ${dotTone}`} aria-hidden />
      {phases[status.phase]}
    </span>
  ) : undefined;

  const footer = status ? (
    <>
      <button type="button" disabled={saving} className="btn-ghost mr-auto" onClick={() => setConfirm(true)}>
        Restart server
      </button>
      {status.available && (
        <button
          type="button"
          disabled={saving || status.phase === "building"}
          className="btn-primary"
          onClick={() => void send("update")}
        >
          Update to v{status.available}
        </button>
      )}
    </>
  ) : undefined;

  return (
    <>
      <Modal open onClose={onClose} title={peer.name} width={460} headerAction={headerAction} footer={footer} focusSelf>
        <div className="linked-server-modal-body">
          {error ? (
            <p className="text-[12.5px] text-warn">{error}</p>
          ) : !status ? (
            <div className="flex items-center gap-2 py-2 text-[12.5px] text-muted">
              <Spinner className="size-3.5" />
              <span>Connecting…</span>
            </div>
          ) : (
            <>
              <div className="linked-server-stats">
                <div className="linked-server-stat">
                  <div className="linked-server-stat-label">Version</div>
                  <div className="linked-server-stat-value">v{status.version}</div>
                </div>
                <div className="linked-server-stat">
                  <div className="linked-server-stat-label">Free space</div>
                  <div className="linked-server-stat-value">{(status.free / 1e9).toFixed(1)} GB</div>
                </div>
                <div className="linked-server-stat">
                  <div className="linked-server-stat-label">Activity</div>
                  <div className="linked-server-stat-value">{plural(status.renders, "render")}</div>
                </div>
              </div>
              <p className="text-[12px] text-muted tnum">
                {plural(status.tasks, "active request")} · {status.transcription ? "Transcription on" : "Transcription unavailable"}
              </p>
              {status.phase === "failed" && (
                <p className="text-[12px] text-warn">Update failed. Check the server log.</p>
              )}
              <div className="flex items-center justify-between gap-4 border-t border-seam pt-3">
                <span className="text-[12.5px] text-fg">Update automatically when idle</span>
                <Toggle
                  label="Update automatically when idle"
                  checked={status.automatic}
                  disabled={saving}
                  onChange={on => void send(on ? "automatic" : "manual")}
                />
              </div>
            </>
          )}
          <span role="status" className="text-[12px] text-muted empty:hidden">{notice}</span>
        </div>
      </Modal>
      {confirm && (
        <ConfirmDialog
          open
          title="Restart Scarlet Server?"
          body={`Scarlet will restart on ${peer.name} after its work finishes. Connected editors will briefly lose the connection.`}
          confirmLabel="Restart"
          onClose={() => setConfirm(false)}
          onConfirm={async () => { setConfirm(false); await send("restart"); }}
        />
      )}
    </>
  );
}
