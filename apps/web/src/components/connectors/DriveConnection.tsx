import { ConnectionState } from "./ConnectionState";
import { trackSave } from "../../lib/pendingSaves";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { errorMessage, IS_MOCK } from "../../lib/client";
import { connectors, type ConnectorStatus } from "../../lib/connectors";
import { desktop } from "../../lib/desktop";
import { ConfirmDialog, Icon, InlineError, Spinner, Toggle } from "../ui/primitives";

export function GoogleDriveMark({ size = 22 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinejoin="round" aria-hidden><path d="M8.5 3h7L23 16l-3.5 6h-15L1 16zM8.5 3 16 16M4.5 22l7.5-13M8 16h15" /></svg>;
}

interface ConnectionProps {
  onConnected?: (status: ConnectorStatus) => void;
  chooseMore?: boolean;
  link?: string;
  disabled?: boolean;
  onPicking?: (active: boolean) => void;
}

export function DriveConnection(props: ConnectionProps) {
  return <GoogleConnection {...props} />;
}

export function GooglePhotosConnection({ onConnected, children }: Pick<ConnectionProps, "onConnected"> & { children?: ReactNode }) {
  return <GoogleConnection photos onConnected={onConnected}>{children}</GoogleConnection>;
}

function GoogleConnection({ photos, onConnected, chooseMore, link, disabled, onPicking, children }: ConnectionProps & { photos?: boolean; children?: ReactNode }) {
  const name = photos ? "Google Photos" : "Google Drive";
  const connector = () => photos ? connectors(null, "google-photos") : connectors();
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
        const next = await connector().status();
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
  }, [busy, chooseMore, photos]);

  const act = async (work: () => Promise<ConnectorStatus>) => {
    ++version.current;
    setBusy(true);
    setError("");
    try { setStatus(await work()); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };

  const connect = async () => {
    const google = connector();
    const { authUrl } = await google.connect(link);
    try {
      if (new URL(authUrl).origin !== "https://accounts.google.com") throw new Error("Couldn’t open Google sign-in.");
      await desktop.openUrl(authUrl);
      launched.current = true;
    } catch (e) {
      await google.cancel().catch(() => {});
      throw e;
    }
    return google.status();
  };

  const cancel = () => {
    launched.current = false;
    void act(() => connector().cancel());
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

  return <section className={onConnected ? "space-y-3" : "card space-y-4 p-5"} aria-label={name}>
    <div className="flex items-center gap-3 flex-wrap">
      <div className="transcription-heading min-w-0 flex-1 basis-48">
        {!onConnected && <span className="transcription-glyph">{photos ? <Icon name="image" size={22} /> : <GoogleDriveMark />}</span>}
        <div className="min-w-0">
          {!onConnected && <h2>{name}</h2>}
          <p className="leading-5 text-muted break-words">
            {status?.connecting ? photos ? "Finish signing in with Google in your browser." : "Finish signing in with Google and choose files in your browser."
              : status?.connected && !(photos && !onConnected) ? status.account || "Connected on this computer"
              : photos ? "Choose photos and videos in your browser, then review them in Media before downloading."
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
            ? <button type="button" className="btn-primary" disabled={busy} onClick={() => void act(connect)}>Connect {name}</button>
            : !status && <button type="button" className="btn-ghost" onClick={() => void act(() => connector().status())}>Retry</button>}
    </div>
    {photos && status?.configured && !status.connecting && <p className={`text-description text-muted${onConnected ? "" : " ml-9"}`}>
      Scarlet can read only the files you choose. Imports are available for projects on this computer. Imported files can be shared with the models you choose.
    </p>}
    {!photos && status?.connected && !onConnected ? <div className="flex items-center justify-between gap-4 border-t border-line pt-4">
      <div><p className="text-[13px]">Allow imports from linked computers</p>
        <p className="text-[12px] text-muted mt-1 max-w-xl">Your other computers on the same account can browse the Drive files you chose and add them to projects here. Google sign-in stays on this computer.</p></div>
      <Toggle label="Allow imports from linked computers" checked={status.allowLinked} disabled={busy}
        onChange={value => void act(() => trackSave(connectors().allowLinked(value)))} />
    </div> : status && !status.connecting && !status.connected && (!photos || !status.configured) && <p className={`text-description text-muted${onConnected ? "" : " ml-9"}`}>
      {status.needsReconnect && <>Reconnect to use selected files only. To remove earlier access to all files, revoke Scarlet in your{" "}
        <button type="button" className="underline" onClick={() => void desktop.openUrl("https://myaccount.google.com/permissions")
          .catch(e => setError(errorMessage(e)))}>Google Account</button> first. This can disconnect YouTube too. </>}
      {status.configured ? "Google allows changes to files you choose. Scarlet only reads and downloads them. Your originals stay untouched."
        : IS_MOCK ? `Connect ${name} in your own library.` : `Google sign-in for ${photos ? "Photos" : "Drive"} isn’t configured in this build.`}
    </p>}
    {photos && status?.connected && !status.connecting && children}
    <InlineError>{error || status?.error}</InlineError>
    <ConfirmDialog open={asking} onClose={() => setAsking(false)} title={`Disconnect ${name}?`} confirmLabel="Disconnect"
      body={`Scarlet will forget this account on this computer and cancel unfinished ${photos ? "Photos" : "Drive"} imports. Files already added to projects will stay there.`}
      onConfirm={() => { setAsking(false); void act(() => trackSave(connector().disconnect())); }} />
  </section>;
}
