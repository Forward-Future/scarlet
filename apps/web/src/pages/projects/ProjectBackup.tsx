import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Icon, InlineError, Modal, Spinner } from "../../components/ui/primitives";
import { errorMessage, localRequest } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { fmtBytes, plural } from "../../lib/format";
import { visibleName } from "../../lib/fileName";
import { useBeforeUnloadGuard } from "../../lib/uiHooks";
import { useProjectStore } from "../../stores/project";
import "./projectBackup.css";

type Summary = { projectBytes: number; mediaCount: number; mediaBytes: number; exportName?: string; exportBytes: number };
type Result = { folder: string; bytes: number } | { projectId: string; name: string };
type Progress = { copied: number; total: number; result?: Result; error?: string };
const route = (id: string) => "/projects/" + encodeURIComponent(id) + "/backup";
const jobPath = (id: string) => "/project-backups/" + encodeURIComponent(id);

/** Keep the operation in the engine. Poll by ID so a long copy never depends on one HTTP connection. */
function CopyProgress({ jobId, restoring, onDone, onFailure }: {
  jobId: string; restoring: boolean; onDone(result: Result): void; onFailure(reason: string): void;
}) {
  const [progress, setProgress] = useState<Progress>();
  const [cancel, setCancel] = useState<"idle" | "busy" | "error">("idle");
  const [lost, setLost] = useState(false);
  const callbacks = useRef({ onDone, onFailure });
  callbacks.current = { onDone, onFailure };
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    let failed = 0;
    const poll = async () => {
      try {
        const state = await localRequest<Progress>("GET", jobPath(jobId), undefined, { signal, cache: "no-store" });
        if (signal.aborted) return;
        if (state.result) return callbacks.current.onDone(state.result);
        if (state.error) return callbacks.current.onFailure(state.error);
        setProgress(state);
        setLost(false);
        failed = 0;
      } catch {
        if (signal.aborted) return;
        if (++failed >= 10) return callbacks.current.onFailure("Couldn’t confirm whether the copy finished. Check the destination before trying again.");
        setLost(true);
      }
      timer = window.setTimeout(poll, failed ? 1500 : 500);
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [jobId]);
  const stop = async () => {
    setCancel("busy");
    try { await localRequest("DELETE", jobPath(jobId)); }
    catch { setCancel("error"); }
  };
  const label = lost ? "Reconnecting…" : cancel === "busy" ? "Cancelling…" : restoring ? "Opening backup…" : "Backing up…";
  return <div className="project-copy-progress">
    <div role="status"><span>{label}</span>{!!progress?.total && <small>{fmtBytes(progress.copied)} of {fmtBytes(progress.total)}</small>}</div>
    <progress className="activity-progress" aria-label={label} value={progress?.total ? progress.copied : undefined} max={progress?.total || 1} />
    {cancel === "error" && <InlineError>Couldn’t cancel. Try again.</InlineError>}
    <button className="btn-ghost" type="button" disabled={cancel === "busy"} onClick={() => void stop()}>Cancel</button>
  </div>;
}

export function ProjectBackup({ project, onClose }: { project: { id: string; name: string }; onClose(): void }) {
  const [summary, setSummary] = useState<Summary>();
  const [retry, setRetry] = useState(0);
  const [includeExport, setIncludeExport] = useState(true);
  const [destination, setDestination] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState("");
  const [saved, setSaved] = useState("");
  useBeforeUnloadGuard(!!job || busy);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    void localRequest<Summary>("GET", route(project.id), undefined, { signal, cache: "no-store" })
      .then(data => { if (!signal.aborted) setSummary(data); })
      .catch(e => { if (!signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [project.id, retry]);
  const choose = async () => {
    setBusy(true);
    setError("");
    try {
      const folder = await desktop.pickFolder("Choose where to save the backup");
      if (folder) setDestination(folder);
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const start = async () => {
    if (!destination || !summary || busy) return;
    setBusy(true);
    setError("");
    try {
      const { jobId } = await localRequest<{ jobId: string }>("POST", route(project.id), {
        folder: destination, includeExport: !!summary.exportName && includeExport,
      });
      setJob(jobId);
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const total = summary && summary.projectBytes + summary.mediaBytes + (includeExport && summary.exportName ? summary.exportBytes : 0);
  return <Modal open onClose={() => { if (!busy && !job) onClose(); }} title={saved ? "Backup saved" : "Back up project"} width={480} focusSelf
    footer={job ? undefined : saved ? <>
      <button type="button" className="btn-ghost" onClick={() => void desktop.revealPath(saved).catch(e => setError(errorMessage(e)))}>Show backup</button>
      <button type="button" className="btn-primary" onClick={onClose}>Done</button>
    </> : <>
      {total !== undefined && <span className="project-copy-total">Total <strong>{fmtBytes(total)}</strong></span>}
      <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
      {!summary && error ? <button type="button" className="btn-primary" onClick={() => setRetry(n => n + 1)}>Try again</button> :
        <button type="button" className="btn-primary" disabled={!summary || busy || !destination} onClick={() => void start()}>Back up</button>}
    </>}>
    <div className="project-copy">
      {saved ? <><p className="project-copy-path" dir="auto">{visibleName(saved)}</p><p>Choose Open backup in Projects to edit a copy.</p></> :
        job ? <CopyProgress jobId={job} restoring={false} onFailure={reason => { setJob(""); setError(reason); }}
          onDone={result => { setJob(""); if ("folder" in result) setSaved(result.folder); }} /> : <>
          <h3 dir="auto">{visibleName(project.name)}</h3>
          {!summary && !error && <p role="status"><Spinner /> Checking files…</p>}
          {summary && <>
            <div className="project-copy-files">
              <div><Icon name="history" size={16} /><span>Project and edit history</span><small>{fmtBytes(summary.projectBytes)}</small></div>
              <div><Icon name="film" size={16} /><span>{plural(summary.mediaCount, "original file")}</span><small>{fmtBytes(summary.mediaBytes)}</small></div>
              {summary.exportName && <label title={visibleName(summary.exportName)}>
                <input type="checkbox" checked={includeExport} onChange={e => setIncludeExport(e.target.checked)} />
                <span>Include final export</span><small>{fmtBytes(summary.exportBytes)}</small>
              </label>}
            </div>
            <div className="project-copy-destination">
              <Icon name="folder" size={16} />
              <span title={destination ? visibleName(destination) : undefined} dir="auto">{destination ? visibleName(destination) : "Save to"}</span>
              <button type="button" disabled={busy} className="btn-ghost" onClick={() => void choose()}>{destination ? "Change…" : "Choose folder…"}</button>
            </div>
          </>}
        </>}
      <InlineError>{error}</InlineError>
    </div>
  </Modal>;
}

/**
 * The picker supplies the source. Restoring always creates its own library project. The page holds the dialog apart from
 * its button, which moves once an empty library has a project: a copy under way must not go with it.
 */
export function useOpenBackup() {
  const navigate = useNavigate();
  const [picking, setPicking] = useState(false);
  const [folder, setFolder] = useState("");
  const [error, setError] = useState("");
  const [job, setJob] = useState("");
  const [starting, setStarting] = useState(false);
  useBeforeUnloadGuard(starting || !!job);
  const choose = async () => {
    setPicking(true);
    try { setFolder(await desktop.pickFolder("Open a Scarlet backup folder") ?? ""); }
    catch (e) { setError(errorMessage(e)); }
    finally { setPicking(false); }
  };
  const close = () => { if (!job && !starting) { setFolder(""); setError(""); } };
  const start = async () => {
    setStarting(true);
    setError("");
    try { setJob((await localRequest<{ jobId: string }>("POST", "/projects/restore", { folder })).jobId); }
    catch (e) { setError(errorMessage(e)); }
    finally { setStarting(false); }
  };
  return {
    button: (compact: boolean) => <button type="button" className={compact ? "btn-icon" : "btn-ghost"} aria-label="Open backup" title="Open backup"
      disabled={picking} onClick={() => void choose()}><Icon name="folder" size={16} />{!compact && "Open backup"}</button>,
    dialog: (folder || error) && <Modal open title="Open backup" onClose={close} focusSelf footer={!job && <>
      <button type="button" className="btn-ghost" disabled={starting} onClick={close}>Cancel</button>
      {folder && <button type="button" className="btn-primary" disabled={starting} onClick={() => void start()}>Open copy</button>}
    </>}>
      <div className="project-copy">
        {job ? <CopyProgress jobId={job} restoring onFailure={reason => { setJob(""); setError(reason); }} onDone={result => {
          setJob(""); setFolder("");
          if ("projectId" in result) {
            void useProjectStore.getState().loadList(true);
            navigate("/p/" + encodeURIComponent(result.projectId));
          }
        }} /> : folder && <>
          <h3 dir="auto" title={visibleName(folder)}>{visibleName(folder.split(/[\\/]/).filter(Boolean).at(-1) || folder)}</h3>
          <p>Scarlet will copy this project and its files into your library. The backup stays where it is.</p>
        </>}
        <InlineError>{error}</InlineError>
      </div>
    </Modal>,
  };
}
