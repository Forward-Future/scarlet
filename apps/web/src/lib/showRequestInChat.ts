const FLASH_MS = 1200;
const flashTimers = new WeakMap<HTMLElement, number>();

/**
 * The chat or edits-rail row for a request: its own line of what it is doing, not one of a request drawn inside it, or
 * its bubble while it waits its turn.
 */
function chatRowOf(taskId: string): { scroll: HTMLElement; flash: HTMLElement } | undefined {
  const escaped = CSS.escape(taskId);
  const run = document.querySelector<HTMLElement>(`#conversation-panel:not([hidden]) .conversation-turn:not([hidden]) :is([data-run="${escaped}"], [data-queued="${escaped}"])`)
    ?? document.querySelector<HTMLElement>(`#simple-chat :is([data-run="${escaped}"], [data-queued="${escaped}"])`)
    ?? document.querySelector<HTMLElement>(`.review-rail [data-run="${escaped}"]`);
  if (!run) return;
  // In the edits rail, a revision inside a folded Working section lights that section's header instead.
  const foldedSection = run.closest<HTMLElement>(".review-sec-body[hidden]");
  if (foldedSection?.previousElementSibling instanceof HTMLElement) {
    return { scroll: foldedSection.previousElementSibling, flash: foldedSection.previousElementSibling };
  }
  const now = [...run.querySelectorAll<HTMLElement>(".req-now")].find(row => row.closest("[data-run]") === run);
  return { scroll: now ?? run, flash: now ?? run };
}

/** Bring a request into the middle of the chat and light it for a moment. `runId` is its first attempt's. */
export function showRequestInChat(runId: string) {
  const row = chatRowOf(runId);
  if (!row) return;
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  row.scroll.scrollIntoView?.({ block: "center", behavior: still ? "auto" : "smooth" });
  const prev = flashTimers.get(row.flash);
  if (prev !== undefined) window.clearTimeout(prev);
  row.flash.removeAttribute("data-flash");
  void row.flash.offsetWidth;
  row.flash.setAttribute("data-flash", "");
  flashTimers.set(row.flash, window.setTimeout(() => {
    row.flash.removeAttribute("data-flash");
    flashTimers.delete(row.flash);
  }, FLASH_MS));
}
