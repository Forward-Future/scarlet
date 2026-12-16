// A native quit can close the webview without a pagehide or a blur. Finish short,
// user-initiated saves while the engine is still running. Background jobs own their recovery.
const pending = new Set<Promise<unknown>>();
const flushers = new Set<() => void>();
let failed = false;

export function trackSave<T>(save: Promise<T>): Promise<T> {
  pending.add(save);
  void save.then(() => pending.delete(save), () => {
    pending.delete(save);
    failed = true;
  });
  return save;
}

/** Whether every save on its way has ended, and any that one of them began, waiting `ms` at most. */
export async function savesSettled(ms: number) {
  const until = performance.now() + ms;
  while (pending.size) {
    const left = until - performance.now();
    if (left <= 0) return false;
    let timer: number | undefined;
    await Promise.race([Promise.allSettled(pending), new Promise(resolve => { timer = window.setTimeout(resolve, left); })]);
    window.clearTimeout(timer);
  }
  return true;
}

export function onFlushSaves(callback: () => void): () => void {
  flushers.add(callback);
  return () => { flushers.delete(callback); };
}

/**
 * The native preference wins over the webview copy at startup. Serialize complete
 * snapshots and retry a failed one on quit, but only until another choice replaces it.
 */
export function nativePreferenceWriter<T>(write: (value: T) => Promise<void>) {
  let latest = Promise.resolve();
  let cancelRetry: (() => void) | undefined;
  return function save(value: T) {
    cancelRetry?.();
    cancelRetry = undefined;
    const send = () => write(value);
    const attempt = latest.then(send, send);
    latest = attempt;
    trackSave(attempt.catch(error => {
      if (latest !== attempt) return;
      cancelRetry = onFlushSaves(() => save(value));
      throw error;
    }));
  };
}

/** The native window checks synchronously. Start deferred writes only once, then poll for completion. */
export function flushSaves(start: boolean) {
  if (start) {
    failed = false;
    const field = document.activeElement;
    if (field instanceof HTMLElement && field.hasAttribute("data-save-on-blur")) field.blur();
    for (const flush of flushers) {
      try { flush(); } catch { failed = true; }
    }
  }
  if (pending.size) return "saving";
  if (failed) return "failed";
  // An explicit Save (for example, custom model paths) still belongs to the editor.
  return window.dispatchEvent(new Event("beforeunload", { cancelable: true })) ? "ready" : "unsaved";
}
