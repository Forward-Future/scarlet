import { ConnectionState } from "./ConnectionState";
import { trackSave } from "../../lib/pendingSaves";
import { useEffect, useRef, useState } from "react";
import { errorMessage, IS_MOCK } from "../../lib/client";
import { connectors, type ConnectorStatus } from "../../lib/connectors";
import { desktop } from "../../lib/desktop";
import { ConfirmDialog, InlineError, Spinner, Toggle } from "../ui/primitives";

export function GoogleDriveMark({ size = 22 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinejoin="round" aria-hidden><path d="M8.5 3h7L23 16l-3.5 6h-15L1 16zM8.5 3 16 16M4.5 22l7.5-13M8 16h15" /></svg>;
}

export function DriveConnection({ onConnected, chooseMore, link, disabled, onPicking }: {
  onConnected?: (status: ConnectorStatus) => void;
  chooseMore?: boolean;
  link?: string;
  disabled?: boolean;
  onPicking?: (active: boolean) => void;
}) {
  const [status, setStatus] = useState<ConnectorStatus>();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState("");
  const ready = useRef(onConnected);
  ready.current = onConnected;
  const version = useRef(0);
  const launched = useRef(false);
  const picking = busy || !!status?.connecting;
  useEffect(() => { onPicking?.(picking); }, [onPicking, picking]);

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    const read = async () => {
      const asked = version.current;
      try {
        const next = await connectors().status();
        if (disposed || version.current !== asked) return;
        setStatus(next);
        if (next.connecting) timer = window.setTimeout(read, 1200);
        else {
          if (next.connected && !next.error && (!chooseMore || launched.current)) ready.current?.(next);
          launched.current = false;
        }
      } catch (e) {
        if (!disposed && version.current === asked) setError(errorMessage(e));
      }
    };
    if (!busy) void read();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [busy, chooseMore]);

  const act = async (work: () => Promise<ConnectorStatus>) => {
    ++version.current;
    setBusy(true);
    setError("");
    try { setStatus(await work()); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };

  const connect = async () => {
    const drive = connectors();
    const { authUrl } = await drive.connect(link);
    try {
      if (new URL(authUrl).origin !== "https://accounts.google.com") throw new Error("Couldn’t open Google sign-in.");
      await desktop.openUrl(authUrl);
      launched.current = true;
    } catch (e) {
      await drive.cancel().catch(() => {});
      throw e;
    }
    return drive.status();
  };

  const cancel = () => {
    launched.current = false;
    void act(() => connectors().cancel());
  };
  if (chooseMore) return <div className="mb-3 space-y-2">
    <div className="flex items-center gap-3 flex-wrap">
      <button type="button" className="btn-ghost" disabled={busy || disabled}
        onClick={status?.connecting ? cancel : () => void act(connect)}>
        {status?.connecting ? "Cancel selection" : link ? "Choose this file in Google Drive" : "Choose in Google Drive"}
      </button>
      {status?.connecting && <span className="text-xs text-muted">Choose files in your browser.</span>}
    </div>
    <InlineError>{error || status?.error}</InlineError>
  </div>;

  return <section className={onConnected ? "space-y-3" : "card space-y-4 p-5"} aria-label="Google Drive">
    <div className="flex items-center gap-3 flex-wrap">
      <div className="transcription-heading min-w-0 flex-1 basis-48">
        {!onConnected && <span className="transcription-glyph"><GoogleDriveMark /></span>}
        <div className="min-w-0">
          {!onConnected && <h2>Google Drive</h2>}
          <p className="leading-5 text-muted break-words">
            {status?.connecting ? "Finish signing in with Google and choose files in your browser."
              : status?.connected ? status.account || "Connected on this computer"
              : "Choose files in Google Drive. Scarlet downloads them directly to the computer with your project."}
          </p>
        </div>
      </div>
      {!onConnected && status && !status.connecting && !status.needsReconnect && (status.connected || status.configured) && (
        <div className="order-last basis-full pl-9 text-description text-muted">
          <ConnectionState connected={status.connected} />
        </div>
      )}
      {!status && !error ? <Spinner className="size-4" /> : status?.connecting
        ? <button type="button" className="btn-ghost" disabled={busy} onClick={cancel}>Cancel</button>
        : status?.connected
          ? <button type="button" className="btn-ghost" disabled={busy} onClick={() => setAsking(true)}>Disconnect</button>
          : status?.configured
            ? <button type="button" className="btn-primary" disabled={busy} onClick={() => void act(connect)}>Connect Google Drive</button>
            : !status && <button type="button" className="btn-ghost" onClick={() => void act(() => connectors().status())}>Retry</button>}
    </div>
    {status?.connected && !onConnected ? <div className="ml-9 flex items-center justify-between gap-4 border-t border-line pt-4">
      <div><p className="text-[13px]">Allow imports from linked computers</p>
        <p className="text-[12px] text-muted mt-1 max-w-xl">Your other computers on the same account can browse the Drive files you chose and add them to projects here. Google sign-in stays on this computer.</p></div>
      <Toggle label="Allow imports from linked computers" checked={status.allowLinked} disabled={busy}
        onChange={value => void act(() => trackSave(connectors().allowLinked(value)))} />
    </div> : status && !status.connecting && !status.connected && <p className={`text-description text-muted${onConnected ? "" : " ml-9"}`}>
      {status.needsReconnect && <>Reconnect to use selected files only. To remove earlier access to all files, revoke Scarlet in your{" "}
        <button type="button" className="underline" onClick={() => void desktop.openUrl("https://myaccount.google.com/permissions")
          .catch(e => setError(errorMessage(e)))}>Google Account</button> first. This can disconnect YouTube too. </>}
      {status.configured ? "Google allows changes to files you choose. Scarlet only reads and downloads them. Your originals stay untouched."
        : IS_MOCK ? "Connect Google Drive in your own library." : "Google sign-in for Drive isn’t configured in this build."}
    </p>}
    {(error || status?.error) && <div className={onConnected ? undefined : "ml-9"}><InlineError>{error || status?.error}</InlineError></div>}
    <ConfirmDialog open={asking} onClose={() => setAsking(false)} title="Disconnect Google Drive?" confirmLabel="Disconnect"
      body="Scarlet will forget this account on this computer and cancel unfinished Drive imports. Files already added to projects will stay there."
      onConfirm={() => { setAsking(false); void act(() => trackSave(connectors().disconnect())); }} />
  </section>;
}
