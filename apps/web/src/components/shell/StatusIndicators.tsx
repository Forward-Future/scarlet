import { useEffect, useState } from "react";
import { activeDevice } from "../../lib/client";
import { deviceName } from "../../lib/deviceScope";
import { reconnectRealtime } from "../../lib/realtime";
import { useUiStore } from "../../stores/ui";
import { ReconnectButton } from "./ReconnectButton";

type Tone = "warn" | "bad";

const DOT: Record<Tone, string> = {
  warn: "bg-warn",
  bad: "bg-bad",
};

function Dot({ tone, pulse = false }: { tone: Tone; pulse?: boolean }) {
  return <span className={`size-2 shrink-0 rounded-full ${DOT[tone]} ${pulse ? "pulse" : ""}`} aria-hidden />;
}

/**
 * Live connection to Scarlet (it pushes previews, progress and notes). Invisible while healthy; says what is wrong, in words, when it is not.
 * A short grace period hides the normal connect-on-startup blip.
 */
export function useConnectionNotice() {
  const ws = useUiStore((s) => s.wsStatus);
  const [visible, setVisible] = useState(false);

  // The grace period runs from when the connection dropped. Going from reconnecting to offline doesn't start it again.
  const down = ws !== "open";
  useEffect(() => {
    if (!down) {
      setVisible(false);
      return;
    }
    const t = setTimeout(() => setVisible(true), 2500);
    return () => clearTimeout(t);
  }, [down]);

  if (!visible || ws === "open") return null;
  const reconnecting = ws === "connecting";
  // A project open from another computer stays on screen when that computer goes offline, with Reconnect beside this.
  const reconnect = activeDevice && !reconnecting
    ? <ReconnectButton device={activeDevice} name={deviceName(activeDevice)} onReconnected={reconnectRealtime} /> : null;
  return {
    reconnecting, reconnect,
    message: reconnecting ? "Reconnecting to Scarlet…" : "Offline: live updates paused",
    detail: "Live updates are paused. Your work is saved either way.",
  };
}

export function ConnectionStatus() {
  const notice = useConnectionNotice();
  if (!notice) return null;
  const { reconnecting, message, detail, reconnect } = notice;
  return (<>
    <span
      role="status"
      className={`inline-flex min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-[12px] ${reconnecting ? "bg-warn/10 text-warn" : "bg-bad/10 text-bad"}`}
      title={detail}
    >
      <Dot tone={reconnecting ? "warn" : "bad"} pulse={reconnecting} />
      <span className="truncate">{message}</span>
    </span>
    {reconnect}
  </>);
}
