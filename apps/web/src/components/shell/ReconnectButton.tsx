import { useEffect, useState, type MouseEvent } from "react";
import { errorMessage } from "../../lib/client";
import { desktop, isDesktop } from "../../lib/desktop";
import { reconnectDevice } from "../../lib/linkedDevices";

export async function openExternal(url: string) {
  if (isDesktop()) await desktop.openUrl(url);
  else window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * Reconnect, wherever something of another computer shows while that computer is offline: its projects in the list, its
 * row in Settings, a project of it that is open. Nothing of it leaves the screen when it goes; this tries it again now.
 * When it still doesn't answer, the press says so beside it for a moment.
 */
export function ReconnectButton({ device, name, className = "btn-quiet text-[12px] py-1 px-2", onReconnected }: {
  /** The computer to reach. */
  device: string;
  /** Its name, for the button's full name. */
  name?: string;
  className?: string;
  /** Called once it answers again. */
  onReconnected?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(""), 6000);
    return () => window.clearTimeout(timer);
  }, [note]);
  async function press(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    setBusy(true); setNote("");
    try {
      const view = await reconnectDevice(device);
      if (view.state === "signingIn" && view.authURL) { await openExternal(view.authURL); setNote("Sign in again in your browser"); }
      else if (view.peers.find(p => p.id === device)?.online) onReconnected?.();
      else setNote("Still offline");
    } catch (err) { setNote(errorMessage(err)); }
    finally { setBusy(false); }
  }
  return <span className="reconnect">
    <button type="button" className={className} disabled={busy} onClick={e => void press(e)}
      aria-label={name ? `Reconnect to ${name}` : "Reconnect"} title={name ? `Reconnect to ${name}` : undefined}>
      {busy ? "Reconnecting…" : "Reconnect"}
    </button>
    <span className="reconnect-note" role="status">{note}</span>
  </span>;
}
