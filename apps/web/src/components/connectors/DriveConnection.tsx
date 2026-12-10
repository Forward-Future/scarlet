import { useEffect, useRef, useState } from "react";
import { errorMessage, IS_MOCK } from "../../lib/client";
import { connectors, type ConnectorStatus } from "../../lib/connectors";
import { desktop } from "../../lib/desktop";
import { ConfirmDialog, InlineError, Spinner, Toggle } from "../ui/primitives";

export function GoogleDriveMark({ size = 22 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinejoin="round" aria-hidden><path d="M8.5 3h7L23 16l-3.5 6h-15L1 16zM8.5 3 16 16M4.5 22l7.5-13M8 16h15" /></svg>;
}

export function DriveConnection({ onConnected }: { onConnected?: () => void }) {
  const [status, setStatus] = useState<ConnectorStatus>();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState("");
  const ready = useRef(onConnected);
  ready.current = onConnected;
  const version = useRef(0);

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    const read = async () => {
      const asked = version.current;
      try {
        const next = await connectors().status();
        if (disposed || version.current !== asked) return;
        setStatus(next);
        if (next.connected) ready.current?.();
        if (next.connecting) timer = window.setTimeout(read, 1200);
      } catch (e) {
        if (!disposed && version.current === asked) setError(errorMessage(e));
      }
    };
    if (!busy) void read();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [busy]);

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
    const { authUrl } = await drive.connect();
    try {
      if (new URL(authUrl).origin !== "https://accounts.google.com") throw new Error("Couldn’t open Google sign-in.");
      await desktop.openUrl(authUrl);
    } catch (e) {
      await drive.cancel().catch(() => {});
      throw e;
    }
    return drive.status();
  };

  return <section className={onConnected ? "space-y-3" : "card space-y-4 p-5"} aria-label="Google Drive">
    <div className="flex items-center gap-3 flex-wrap">
      <div className="transcription-heading min-w-0 flex-1 basis-48">
        {!onConnected && <span className="transcription-glyph"><GoogleDriveMark /></span>}
        <div className="min-w-0">
          {!onConnected && <h2>Google Drive</h2>}
          <p className="leading-5 text-muted break-words">
            {status?.connecting ? "Finish signing in with Google in your browser."
              : status?.connected ? status.account || "Connected on this computer"
              : "Find footage or paste a file link. Scarlet downloads it directly to the computer with your project."}
          </p>
        </div>
      </div>
      {!status && !error ? <Spinner className="size-4" /> : status?.connecting
        ? <button type="button" className="btn-ghost" disabled={busy} onClick={() => void act(() => connectors().cancel())}>Cancel</button>
        : status?.connected
          ? <button type="button" className="btn-ghost" disabled={busy} onClick={() => setAsking(true)}>Disconnect</button>
          : status?.configured
            ? <button type="button" className="btn-primary" disabled={busy} onClick={() => void act(connect)}>Connect Google Drive</button>
            : !status && <button type="button" className="btn-ghost" onClick={() => void act(() => connectors().status())}>Retry</button>}
    </div>
    {status?.connected && !onConnected ? <div className="flex items-center justify-between gap-4 border-t border-line pt-4">
      <div><p className="text-[13px]">Allow imports from linked computers</p>
        <p className="text-[12px] text-muted mt-1 max-w-xl">Your other computers on the same account can browse Drive media and add it to projects here. Google sign-in stays on this computer.</p></div>
      <Toggle label="Allow imports from linked computers" checked={status.allowLinked} disabled={busy}
        onChange={value => void act(() => connectors().allowLinked(value))} />
    </div> : status && !status.connecting && !status.connected && <p className="text-[12px] text-muted">
      {status.configured ? "Scarlet requests read-only access to your Drive files. You choose which files to import."
        : IS_MOCK ? "Connect Google Drive in your own library." : "Google sign-in for Drive isn’t configured in this build."}
    </p>}
    <InlineError>{error || status?.error}</InlineError>
    <ConfirmDialog open={asking} onClose={() => setAsking(false)} title="Disconnect Google Drive?" confirmLabel="Disconnect"
      body="Scarlet will forget this account on this computer and cancel unfinished Drive imports. Files already added to projects will stay there."
      onConfirm={() => { setAsking(false); void act(() => connectors().disconnect()); }} />
  </section>;
}
