/** A read stuck on a computer that went to sleep holds later news back no longer than this. */
const PATIENCE_MS = 15_000;

/**
 * Read a list of the editor's computers again when there is news of them. The shell also sends device-change during a
 * reconnect: both notifications refresh just once.
 *
 * News that comes while the read for earlier news is out waits for it, and one more read then covers it all, so
 * `refresh` returns its read. Computers coming back after a night asleep sent some 230 notices within seconds, and a
 * read for each, of each list, kept every connection the window has (twice in an editor's log, 2026-12-14).
 */
export function onDeviceRefresh(refresh: (automatic: boolean) => unknown) {
  let pending: "automatic" | "manual" | undefined;
  let reading = 0, more = false;
  const run = async (automatic: boolean) => {
    if (automatic && reading) { more = true; return; }
    more = false;
    reading++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const patience = new Promise(resolve => { timer = setTimeout(resolve, PATIENCE_MS); });
    try { await Promise.race([refresh(automatic), patience]); } catch { /* The list says so itself. */ }
    clearTimeout(timer);
    reading--;
    if (more && !reading) void run(true);
  };
  const wake = (event: Event) => {
    // Heartbeats can continue even when requests keep failing. A manual refresh always takes priority.
    const automatic = event instanceof CustomEvent && event.detail === "devices.updated";
    if (pending) {
      if (!automatic) pending = "manual";
      return;
    }
    pending = automatic ? "automatic" : "manual";
    queueMicrotask(() => {
      const reason = pending;
      pending = undefined;
      if (reason) void run(reason === "automatic");
    });
  };
  window.addEventListener("scarlet:device-change", wake);
  window.addEventListener("scarlet:reconnected", wake);
  return () => {
    pending = undefined;
    more = false;
    window.removeEventListener("scarlet:device-change", wake);
    window.removeEventListener("scarlet:reconnected", wake);
  };
}
