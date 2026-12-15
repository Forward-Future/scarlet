import { useEffect, useState } from "react";
import { serverInstallCommand, type LinkedComputer } from "@scarlet/shared";
import { trackSave } from "../../lib/pendingSaves";
import { desktop } from "../../lib/desktop";
import { errorMessage } from "../../lib/client";
import { deviceCall } from "../../lib/linkedDevices";
import { ConfirmDialog, Toggle } from "../ui/primitives";

const quiet = "btn-quiet text-[12px] py-1 px-2";


type Candidate = { id: string; name: string; ip: string; online: boolean };

export function ServerSetup({ connected, peers, account }: { connected: boolean; peers: LinkedComputer[]; account?: string }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Candidate[]>();
  const [notice, setNotice] = useState("");
  const [users, setUsers] = useState<Record<string, string>>({});
  const [installing, setInstalling] = useState("");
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
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ id: string; name: string; authURL?: string }>();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const linked = peers.find(p => p.managedServer && p.online && p.id === result?.id);

  async function install(candidate?: Candidate) {
    setInstalling(candidate?.id ?? "");
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      const reply = await deviceCall<{ id: string; name: string; authURL?: string }>("/install-server", "POST", candidate
        ? { id: candidate.id, ip: candidate.ip, user: userFor(candidate.id).trim() } : { host: host.trim() });
      setResult(reply);
      if (reply.authURL) await desktop.openUrl(reply.authURL);
      window.dispatchEvent(new Event("scarlet:device-change"));
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }

  return <details onToggle={e => setOpen(e.currentTarget.open)} className="border-t border-seam px-5 py-3 text-[13px]">
    <summary className="cursor-pointer font-medium">Set up Scarlet Server</summary>
    <div className="mt-3 grid gap-3">
      <p className="text-muted">Keep projects on a Mac or Ubuntu computer and let it render while you work here. It can run without a display.</p>
      {!connected && <p>Sign in to Tailscale above first.</p>}
      {connected && <div className="grid gap-2">
        <span className="font-medium">Linux computers on Tailscale</span>
        {!list?.length && <p className="text-muted">{notice || (list
          ? "Sign in to Tailscale on your Linux computer with the same account to see it here."
          : "Looking for computers…")}</p>}
        {list?.map(item => <div key={item.id} className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <strong className="block truncate"><bdi>{item.name}</bdi></strong>
            <span className="text-muted text-[12px]">{item.ip}{!item.online && " · Offline"}</span>
          </div>
          <input className="input w-36 border border-seam rounded-lg px-2 py-1.5" aria-label={"Linux username on " + item.name} placeholder="Linux username"
            autoCapitalize="none" spellCheck={false} maxLength={64} disabled={busy || !item.online}
            value={userFor(item.id)} onChange={e => setUsers({ ...users, [item.id]: e.target.value })} />
          <button type="button" className="btn-primary" aria-label={"Install Scarlet on " + item.name}
            disabled={busy || !item.online || !/^[a-zA-Z0-9_][\w.-]{0,63}$/.test(userFor(item.id).trim())}
            onClick={() => void install(item)}>{busy && installing === item.id ? "Installing…" : "Install Scarlet"}</button>
        </div>)}
        {!!list?.length && <p className="text-muted">Check the Linux username. Use Tailscale SSH or an existing passwordless SSH connection.</p>}
      </div>}
      <div className="grid gap-1.5">
        <label htmlFor="server-ssh">SSH destination</label>
        <span className="flex flex-wrap items-center gap-2">
          <input id="server-ssh" className="input min-w-0 flex-1" type="text" placeholder="user@computer or SSH alias"
            autoCapitalize="none" spellCheck={false} value={host} maxLength={254} disabled={busy}
            onChange={e => { setHost(e.target.value); setError(""); setResult(undefined); }} />
          <button type="button" className="btn-primary" disabled={busy || !connected || !host.trim()}
            onClick={() => void install()}>{busy && !installing ? "Installing…" : "Install on server"}</button>
        </span>
      </div>
      <p className="text-muted">Use an existing SSH connection that works without a password. Scarlet starts automatically and updates when idle.</p>
      <details><summary className="cursor-pointer">What does the server need?</summary>
        <p className="mt-2 text-muted">Allow 5 GB for setup. Use a signed-in Mac with the Xcode command line tools or Ubuntu 24.04. Install Python 3.9 or newer, Git, curl, CMake, a C++ compiler and FFmpeg.</p>
        <p className="mt-1">Ubuntu</p><code className="text-[12px] select-text [overflow-wrap:anywhere]">sudo apt install python3 git curl cmake build-essential ffmpeg</code>
        <p className="mt-1">Mac with Homebrew</p><code className="text-[12px] select-text">brew install python cmake ffmpeg</code>
      </details>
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
        if (active) { setStatus(data); setError(""); setNotice(n => n === "Request sent." ? "" : n); }
      } catch { if (active) setError("Waiting for the server to respond…"); }
      if (active) timer = window.setTimeout(read, 4000);
    }
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [open, path, saving]);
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
          {status.available && <button type="button" disabled={saving || status.phase === "building"} className="btn-ghost" onClick={() => void send("update")}>Update Scarlet to v{status.available}</button>}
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
