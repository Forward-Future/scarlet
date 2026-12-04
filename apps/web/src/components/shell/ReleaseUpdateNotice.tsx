import { useEffect, useState } from "react";
import { desktop } from "../../lib/desktop";
import { checkPublishedUpdate, usePublishedUpdate, type ReleaseChannel } from "../../lib/publishedUpdate";

const CHECK_INTERVAL = 6 * 60 * 60 * 1000;

export function useReleaseChecks(channel: ReleaseChannel | null) {
  useEffect(() => {
    if (!channel) return;
    const check = () => {
      void checkPublishedUpdate(channel).catch(() => { /* Settings reports failures on request. Retry in the background. */ });
    };
    check();
    const timer = setInterval(check, CHECK_INTERVAL);
    window.addEventListener("online", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", check);
    };
  }, [channel]);
}

export function ReleaseUpdateNotice({ channel }: { channel: ReleaseChannel }) {
  useReleaseChecks(channel);
  const update = usePublishedUpdate();
  const [openFailed, setOpenFailed] = useState(false);
  if (!update) return null;
  async function openDownload(url: string) {
    setOpenFailed(false);
    try { await desktop.openUrl(url); }
    catch { setOpenFailed(true); }
  }
  return <aside className="update-control update-corner" aria-label="Scarlet update" aria-live="polite">
    <button type="button" className="update-button" onClick={() => void openDownload(update.url)} title={`Open the download page for Scarlet ${update.version}`}>
      <span className="update-button-dot" aria-hidden="true" />Get Scarlet {update.version}
    </button>
    {openFailed && <span className="update-button-error" role="alert">Couldn’t open the download page. Try again.</span>}
  </aside>;
}
