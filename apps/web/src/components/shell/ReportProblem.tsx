import { useEffect, useId, useState } from "react";
import { desktop, isDesktop } from "../../lib/desktop";
import { errorMessage } from "../../lib/requestError";
import { fileBaseName } from "../../lib/fileName";
import { reportWords, useProblemReport, type SentReport } from "../../lib/problemReportStore";
import { InlineError, Modal, Spinner } from "../ui/primitives";
import { ReportLogs } from "./ReportLogs";
import { useReportProblemShortcut } from "./useReportProblemShortcut";

export { useProblemReport };
export { ReportLink } from "./ReportLink";

type Phase =
  | { phase: "writing" }
  | { phase: "sending" }
  | { phase: "sent"; reference: string }
  | { phase: "failed"; error: string }
  | { phase: "saving"; error: string }
  | { phase: "saved"; path: string };

export function ReportProblemDialog({ open, onClose, follows }: { open: boolean; onClose(): void; follows?: SentReport }) {
  const [words, setWords] = useState("");
  const [includeLogs, setIncludeLogs] = useState(true);
  const [state, setState] = useState<Phase>({ phase: "writing" });
  const fieldId = useId();
  // Closed and opened again, the form starts clean.
  useEffect(() => {
    if (!open) {
      setWords("");
      setIncludeLogs(true);
      setState({ phase: "writing" });
    }
  }, [open]);
  const busy = state.phase === "sending" || state.phase === "saving";
  const close = () => { if (!busy) onClose(); };
  // A report without logs needs a description. A follow-up always needs one.
  const needsDescription = !!follows || !includeLogs;
  const canSend = !busy && (!needsDescription || !!words.trim());

  const send = async () => {
    setState({ phase: "sending" });
    try {
      if (follows) {
        await desktop.sendProblemDetails({ reportId: follows.id, description: words, includeLogs: follows.includeLogs });
        useProblemReport.getState().markDetailed(follows.id);
        onClose();
        return;
      }
      const { reference } = await desktop.sendProblemReport(reportWords(words, includeLogs));
      setState({ phase: "sent", reference });
    } catch (e) {
      setState({ phase: "failed", error: errorMessage(e) });
    }
  };
  const save = async (error: string) => {
    setState({ phase: "saving", error });
    try {
      const path = await desktop.saveProblemReport(reportWords(words, includeLogs));
      setState({ phase: "saved", path });
      await desktop.revealPath(path).catch(() => undefined);
    } catch (e) {
      setState({ phase: "failed", error: errorMessage(e) });
    }
  };

  if (state.phase === "sent") return (
    <Modal open={open} onClose={close} title="Report sent" width={460} footer={<button className="btn-primary" onClick={close}>Done</button>}>
      <p className="text-[13px]" role="status">Thanks. The Scarlet team received your report{includeLogs ? " with diagnostic logs" : " without diagnostic logs"}.</p>
      <p className="text-dim text-[12px] mt-2">Reference <span className="text-muted font-mono select-text">{state.reference}</span></p>
    </Modal>
  );

  if (state.phase === "saved") return (
    <Modal open={open} onClose={close} title="Report saved" width={460} footer={<>
      <button className="btn-ghost" onClick={() => void desktop.revealPath(state.path).catch(() => undefined)}>Show file</button>
      <button className="btn-primary" onClick={close}>Done</button>
    </>}>
      <p className="text-[13px]" role="status">
        Saved <span className="text-fg" title={state.path}>{fileBaseName(state.path)}</span>. If the Scarlet team asks for it, send them this file.
      </p>
    </Modal>
  );

  const failed = state.phase === "failed" || state.phase === "saving" ? state.error : undefined;
  return (
    <Modal open={open} onClose={close} title={follows ? "Add details" : "Report a problem"} width={460} footer={<>
      <button className="btn-ghost" onClick={close} disabled={busy}>Cancel</button>
      {failed !== undefined && !follows && <button className="btn-ghost" onClick={() => void save(failed)} disabled={!canSend}>
        {state.phase === "saving" && <Spinner className="size-3" />}Save as file
      </button>}
      <button className="btn-primary" onClick={() => void send()} disabled={!canSend}>
        {state.phase === "sending" && <Spinner className="size-3" />}
        {state.phase === "sending" ? "Sending…" : failed !== undefined ? "Try again" : follows ? "Send details" : "Send report"}
      </button>
    </>}>
      {follows && <div className="mb-3 rounded-lg border border-line px-3 py-2">
        <div className="label mb-0.5">Report {follows.reference} · sent</div>
        {follows.about && <p className="text-[12.5px] text-muted break-words line-clamp-3 select-text" title={follows.about} data-log-private>{follows.about}</p>}
      </div>}
      <label className={follows ? "label" : "block mb-2 text-[13px] text-muted"} htmlFor={fieldId}>
        {follows ? "What were you doing when it happened?"
          : "Something broken, unexpectedly slow, or behaving incorrectly? Tell us what happened and what you expected instead."}
      </label>
      <textarea id={fieldId} data-log-private className="field min-h-[96px] resize-y" value={words} required={needsDescription} disabled={busy}
        placeholder={follows ? "Anything that helps the team see it happen" : "I clicked Export and the progress bar stayed at 40%."}
        onChange={(e) => setWords(e.target.value)}
        onKeyDown={e => {
          if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
          e.preventDefault();
          if (canSend && !e.repeat) void send();
        }} />
      {!follows && <div className="mt-3">
        <ReportLogs checked={includeLogs} onChange={setIncludeLogs} disabled={busy} />
        <p className="text-dim text-[12px] mt-1">
          {includeLogs
            ? "Logs include recent errors and system details. No videos, projects, transcripts or sign-ins."
            : "The Scarlet team will get your description, app version and platform."}
        </p>
      </div>}
      {failed !== undefined && <InlineError><span data-log-private>Couldn’t send{follows ? " your note" : " the report"}. {failed}</span></InlineError>}
    </Modal>
  );
}

/** The shared form for the shortcut, menus, progress prompts and follow-up notes. */
export function ReportProblemHost() {
  const open = useProblemReport((s) => s.open);
  const follows = useProblemReport((s) => s.follows);
  const hide = useProblemReport((s) => s.hide);
  useReportProblemShortcut();
  return <ReportProblemDialog open={open} onClose={hide} follows={follows} />;
}

/** Settings › About → Report a problem. */
export function ReportProblemCard() {
  const show = useProblemReport((s) => s.show);
  if (!isDesktop()) return null;
  return (
    <section className="card about-telemetry flex flex-wrap items-center justify-between gap-x-5 gap-y-3" aria-labelledby="report-problem-heading">
      <div className="min-w-0 flex-1 basis-72">
        <h2 id="report-problem-heading">Report a problem</h2>
        <p>Tell the Scarlet team what went wrong. You can include diagnostic logs to help us investigate.</p>
      </div>
      <button className="btn-ghost shrink-0" onClick={() => show()}>Report a problem…</button>
    </section>
  );
}

