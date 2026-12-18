import { useState } from "react";
import { appLog, errorName } from "../../lib/appLog";
import { desktop } from "../../lib/desktop";
import { ReportLink } from "./ReportLink";

/**
 * What the window shows when Scarlet can't start, is slow to, or went away under it. Report a problem is the main
 * button only when starting failed: while Scarlet is on its way back it is a quiet one (`waiting`), so a routine
 * reconnect doesn't invite a report.
 */
export function StartupRecovery({ title, detail, showLogs = false, waiting = false, onDefaultLibrary }: {
  title: string; detail: string; showLogs?: boolean; waiting?: boolean; onDefaultLibrary?: (change: Promise<unknown>) => void;
}) {
  const [feedback, setFeedback] = useState("");
  const [resetting, setResetting] = useState(false);
  const customLibraryMissing = detail.includes("Custom library folder unavailable");

  async function openLogs() {
    try {
      const { logDir } = await desktop.info();
      await desktop.openPath(logDir);
      setFeedback("");
    } catch (error) {
      setFeedback(`Couldn’t open logs. ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function useDefaultLibrary() {
    setResetting(true);
    setFeedback("");
    try {
      // The store brings in the editor. A normal launch only needs the recovery controls themselves.
      const { useAuthStore } = await import("../../stores/auth");
      const change = desktop.changeLibraryLocation("", "reset");
      onDefaultLibrary?.(change);
      await change;
      await useAuthStore.getState().bootstrap();
    } catch (error) {
      setFeedback(`Couldn’t switch back to the default library. ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setResetting(false);
    }
  }

  async function copyDetails() {
    try {
      await navigator.clipboard.writeText(`${title}\n${detail}`);
      setFeedback("Error details copied.");
    } catch (error) {
      appLog("error", "clipboard", { what: "diagnostics", name: errorName(error) }, { level: "warn" });
      setFeedback("Select the error message above and copy it manually.");
    }
  }

  return (
    <main className="relative h-full grid place-items-center p-6">
      {/* The window has no title bar of its own on the Mac: this strip moves it. */}
      <div className="absolute inset-x-0 top-0 h-[54px]" data-tauri-drag-region="deep" aria-hidden />
      <section className="max-w-lg space-y-3">
        <h1 className="text-lg font-semibold">{title}</h1>
        <p role="status" className="text-muted whitespace-pre-wrap break-words select-text">{detail}</p>
        <div className="flex flex-wrap gap-2">
          {customLibraryMissing && (
            <button className="btn-primary" disabled={resetting} onClick={useDefaultLibrary}>
              {resetting ? "Switching…" : "Use default library"}
            </button>
          )}
          <ReportLink className={waiting || customLibraryMissing ? "btn-ghost" : "btn-primary"} label="Report a problem" about={`${title}: ${detail}`} />
          {showLogs && <button className="btn-ghost" onClick={openLogs}>Open logs</button>}
          <button className="btn-ghost" onClick={copyDetails}>Copy error details</button>
        </div>
        {feedback && <p role="status" className="text-muted [overflow-wrap:anywhere]">{feedback}</p>}
      </section>
    </main>
  );
}
