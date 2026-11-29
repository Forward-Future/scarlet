import { useState } from "react";
import { appLog, errorName } from "../../lib/appLog";
import { desktop } from "../../lib/desktop";
import { ReportLink } from "./ReportLink";

/**
 * What the window shows when Scarlet can't start, is slow to, or went away under it. Report a problem is the main
 * button only when starting failed: while Scarlet is on its way back it is a quiet one (`waiting`), so a routine
 * reconnect doesn't invite a report.
 */
export function StartupRecovery({ title, detail, showLogs = false, waiting = false }: { title: string; detail: string; showLogs?: boolean; waiting?: boolean }) {
  const [feedback, setFeedback] = useState("");

  async function openLogs() {
    try {
      const { logDir } = await desktop.info();
      await desktop.openPath(logDir);
      setFeedback("");
    } catch (error) {
      setFeedback(`Couldn’t open logs. ${error instanceof Error ? error.message : String(error)}`);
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
          <ReportLink className={waiting ? "btn-ghost" : "btn-primary"} label="Report a problem" about={`${title}: ${detail}`} />
          {showLogs && <button className="btn-ghost" onClick={openLogs}>Open logs</button>}
          <button className="btn-ghost" onClick={copyDetails}>Copy error details</button>
        </div>
        {feedback && <p role="status" className="text-muted">{feedback}</p>}
      </section>
    </main>
  );
}
