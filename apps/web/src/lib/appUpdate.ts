import { useEffect, useState, useSyncExternalStore } from "react";
import { errorMessage } from "./requestError";
import { desktop } from "./desktop";
import { clearUpdatePlace, saveUpdatePlace } from "./updatePlace";
import { buildPercent, refreshUpdateStatus, useUpdateStatus } from "./updateStatus";

// The restart belongs to the app, not to one copy of the control: it can only be started once.
// `about` is the build a refusal was about, so the reason goes when the updater offers another.
let restart = { restarting: false, error: "", about: null as string | null };
const watchers = new Set<() => void>();
const watch = (watcher: () => void) => { watchers.add(watcher); return () => { watchers.delete(watcher); }; };
function setRestart(next: Partial<typeof restart>) {
  restart = { ...restart, ...next };
  watchers.forEach(watcher => watcher());
}

/** The native remote updater also asks the open editor before closing its window. */
export function canRestartForUpdate() {
  return window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
}

async function install(ready: string | null, updatePeers?: () => Promise<boolean>) {
  if (!ready || restart.restarting) return;
  if (!canRestartForUpdate()) {
    setRestart({ error: "Save your changes before restarting.", about: ready });
    return;
  }
  setRestart({ restarting: true, error: "" });
  try {
    if (updatePeers) {
      if (!await updatePeers()) {
        setRestart({ restarting: false });
        return;
      }
      if (!canRestartForUpdate()) throw new Error("Save your changes before restarting.");
    }
    // Settings already bookmarked the project before it unmounted. Keep the editor store out of startup.
    const settings = window.location.pathname === "/settings" ? await import("../stores/ui") : null;
    saveUpdatePlace(settings?.useUiStore.getState().settingsReturnTo);
    await desktop.restartForUpdate(ready);
  } catch (err) {
    clearUpdatePlace();
    setRestart({ restarting: false, error: errorMessage(err), about: ready });
    refreshUpdateStatus();
  }
}

function clearRefusal() {
  if (restart.error) setRestart({ error: "" });
}

/**
 * The update as the editor sees it, shared by the header and Settings › Updates. A newer build
 * takes over from the one that's ready while it is under way.
 */
export function useAppUpdate() {
  const { ready, building, source } = useUpdateStatus();
  const { restarting, error: refused, about } = useSyncExternalStore(watch, () => restart);
  const error = about === ready ? refused : "";
  const [now, setNow] = useState(Date.now);
  const updating = building && building.revision !== ready && !restarting ? building : null;
  const showProgress = !!updating;

  useEffect(() => {
    if (!showProgress) return;
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [showProgress]);

  return {
    ready, restarting, error,
    canInstall: !!ready && !updating && !restarting,
    release: source === "release",
    /** The build under way, when that is what to show, and how far along it is. */
    updating, percent: updating ? buildPercent(updating, now) : 0,
    install: (updatePeers?: () => Promise<boolean>) => install(ready, updatePeers),
    /** Leaving the control puts away why the restart was refused. */
    clearRefusal,
  };
}
