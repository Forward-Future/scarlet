import { useEffect } from "react";
import { desktop, isDesktop } from "../../lib/desktop";
import { pressesLetter } from "../../lib/keyLayout";
import { useProblemReport } from "../../lib/problemReportStore";

/** The Help menu and shortcut also work before the editor and its configurable shortcuts load. */
export function useReportProblemShortcut() {
  useEffect(() => {
    if (!isDesktop()) return;
    const show = () => useProblemReport.getState().show();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey === event.metaKey || !event.shiftKey || event.altKey || event.isComposing
        || !pressesLetter(event, "B")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) show();
    };
    window.addEventListener("keydown", onKeyDown, true);
    const listening = desktop.onReportProblem(show);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      void listening.then(off => off()).catch(() => undefined);
    };
  }, []);
}
