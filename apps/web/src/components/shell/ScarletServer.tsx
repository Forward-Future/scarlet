import { useEffect, useState } from "react";
import { serverInstallCommand, type LinkedComputer } from "@scarlet/shared";
import { desktop } from "../../lib/desktop";
import { errorMessage } from "../../lib/client";
import { deviceCall } from "../../lib/linkedDevices";
import { ConfirmDialog, Toggle } from "../ui/primitives";

const quiet = "btn-quiet text-[12px] py-1 px-2";
const installCommand = serverInstallCommand(__SCARLET_VERSION__);

export function ServerSetup({ connected, peers }: { connected: boolean; peers: LinkedComputer[] }) {
  const [host, setHost] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ name: string; authURL?: string }>();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const linked = peers.find(p => p.managedServer && p.online && p.name === result?.name);

  async function install() {
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      const reply = await deviceCall<{ name: string; authURL?: string }>("/install-server", "POST", { host: host.trim() });
      setResult(reply);
      if (reply.authURL) await desktop.openUrl(reply.authURL);
      window.dispatchEvent(new Event("scarlet:device-change"));
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }

  return <details className="border-t border-seam px-5 py-3 text-[13px]">
    <summary className="cursor-pointer font-medium">Set up Scarlet Server</summary>
    <div className="mt-3 grid gap-3">
      <p className="text-muted">Keep projects on a Mac or Ubuntu computer and let it render while you work here. It can run without a display.</p>
      {!connected && <p>Sign in to Tailscale above first.</p>}
      <label className="grid gap-1.5">
        <span>SSH destination</span>
        <span className="flex flex-wrap items-center gap-2">
          <input className="input min-w-0 flex-1" type="text" placeholder="user@computer or SSH alias"
            autoCapitalize="none" spellCheck={false} value={host} maxLength={254} disabled={busy}
            onChange={e => { setHost(e.target.value); setError(""); setResult(undefined); }} />
          <button type="button" className="btn-primary" disabled={busy || !connected || !host.trim()}
            onClick={() => void install()}>{busy ? "Installing…" : "Install on server"}</button>
        </span>
      </label>
      <p className="text-muted">Use an existing SSH connection that works without a password. Scarlet installs for that user, starts automatically and updates when idle. Allow 5 GB for setup.</p>
      <details>
        <summary className="cursor-pointer">Install from a terminal instead</summary>
        <p className="text-muted my-2">Run this on the server. Open the link it prints and sign in with the same Tailscale account.</p>
        <code className="block select-text text-[12px] [overflow-wrap:anywhere]">{installCommand}</code>
        <button type="button" className={quiet + " mt-1 -ml-2"} onClick={async () => {
          try { await navigator.clipboard.writeText(installCommand); setCopied(true); }
          catch { setError("Select the command above to copy it."); }
        }}>{copied ? "Copied" : "Copy command"}</button>
      </details>
      <div role="status" className="empty:hidden">
        {busy && "Building Scarlet Server on the other computer. This can take several minutes."}
        {linked ? <p>{linked.name} is connected. Choose it in Work from when starting a project.</p>
          : result && <p>{result.name} is installed. {result.authURL
            ? <button className={quiet} type="button" onClick={() => void desktop.openUrl(result.authURL!)}>Finish Tailscale sign-in</button>
            : "Waiting for it to connect…"}</p>}
      </div>
      {error && <p role="alert" className="text-warn">{error}</p>}
    </div>
  </details>;
}

const phases = {
  ready: "Running", checking: "Checking for updates", building: "Preparing update",
  waiting: "Waiting for work to finish", restarting: "Restarting", failed: "Update failed. Check the server log.",
};
type Status = {
  version: string; automatic: boolean; free: number; phase: keyof typeof phases; available?: string;
  tasks: number; renders: number; transcription: boolean;
};

export function ManageServer({ peer }: { peer: LinkedComputer }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<Status>();
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const path = "/server/" + peer.id;
  useEffect(() => {
    if (!open || saving) return;
    let active = true;
    let timer: number;
    async function read() {
      try {
        const data = await deviceCall<Status>(path);
        if (active) { setStatus(data); setError(""); }
      } catch { if (active) setError("Waiting for the server to respond…"); }
      if (active) timer = window.setTimeout(read, 4000);
    }
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [open, path, saving]);
  async function send(action: string) {
    setSaving(true); setNotice("");
    try {
      await deviceCall(path, "POST", { action });
      setNotice(action === "restart" ? "Restart requested. Active work will finish first." : "Request sent.");
    } catch (e) { setNotice(errorMessage(e)); }
    finally { setSaving(false); }
  }
  return <div className="w-full">
    <button type="button" aria-expanded={open} className={quiet + " -ml-2"} onClick={() => setOpen(!open)}>
      {open ? "Hide server details" : "Manage Scarlet Server"}
    </button>
    {open && <div className="grid gap-2 py-2">
      {error ? <p className="text-warn">{error}</p> : !status ? "Connecting…" : <>
        <strong>Scarlet Server v{status.version} · {phases[status.phase]}</strong>
        <small>{(status.free / 1e9).toFixed(1)} GB free · {status.tasks} active requests · {status.renders} renders · {status.transcription ? "Transcription on" : "Transcription unavailable"}</small>
        <div className="flex items-center gap-3"><span>Update automatically when idle</span>
          <Toggle label="Update automatically when idle" checked={status.automatic} disabled={saving}
            onChange={on => void send(on ? "automatic" : "manual")} />
        </div>
        <div className="flex flex-wrap gap-2">
          {status.available && <button type="button" disabled={saving || status.phase === "building"} className="btn-ghost" onClick={() => void send("update")}>Install v{status.available}</button>}
          <button type="button" disabled={saving} className="btn-ghost" onClick={() => setConfirm(true)}>Restart server</button>
        </div>
        <small>Choose {peer.name} in Work from for new projects. Sign in to model providers separately on the server.</small>
      </>}
      <span role="status" className="text-muted empty:hidden">{notice}</span>
    </div>}
    {confirm && <ConfirmDialog open title="Restart Scarlet Server?" body={`Scarlet will restart on ${peer.name} after its work finishes. Connected editors will briefly lose the connection.`}
      confirmLabel="Restart" onClose={() => setConfirm(false)} onConfirm={async () => { setConfirm(false); await send("restart"); }} />}
  </div>;
}
