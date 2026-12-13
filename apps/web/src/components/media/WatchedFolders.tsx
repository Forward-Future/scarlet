import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { WatchedFolder } from "@scarlet/shared";
import { errorMessage, localRequest } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { trackSave } from "../../lib/pendingSaves";
import { visibleName } from "../../lib/fileName";
import { ConfirmDialog, Icon, InlineError } from "../ui/primitives";
import { TipButton } from "../ui/TipButton";

function FolderRow({ watch, onStop }: { watch: WatchedFolder; onStop(): Promise<void> }) {
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const failed = watch.results.filter(result => result.error).length;
  const stop = async () => {
    setStopping(true);
    setError("");
    try { await onStop(); }
    catch (e) { setError(errorMessage(e)); setStopping(false); }
  };
  return <li className="py-1.5">
    <div className="flex items-start gap-2">
      <details className="min-w-0 flex-1">
        <summary className="cursor-pointer text-muted hover:text-fg" title="Show folder and recent imports">
          <bdi className="font-medium text-fg">{visibleName(watch.name)}</bdi>
          {watch.results.length > 0 ? <>
            {" · Recent imports · "}{watch.results.length - failed} added
            {failed > 0 && <span className="text-warn"> · {failed} failed</span>}
          </> : !watch.error && " · Waiting for new files"}
        </summary>
        {watch.folder && <code dir="ltr" className="mt-1 block select-text whitespace-pre-wrap text-dim">{visibleName(watch.folder)}</code>}
        {watch.results.length > 0 && <ul className="mt-1 max-h-36 space-y-1 overflow-y-auto select-text" aria-label="Recent imports">
          {watch.results.map((result, index) => <li key={index} title={new Date(result.at).toLocaleString()} className={result.error ? "text-warn" : "text-muted"}>
            <bdi>{visibleName(result.name)}</bdi> · {result.error ?? "Added"}
          </li>)}
        </ul>}
      </details>
      <button type="button" className="simple-link shrink-0" disabled={stopping} onClick={() => void stop()}
        aria-label={`Stop watching ${visibleName(watch.name)}`} title="Stop watching this folder. Files already added stay in the project.">
        {stopping ? "Stopping…" : "Stop watching"}
      </button>
    </div>
    {watch.error && <p className="text-warn" role="status">{watch.error}</p>}
    <InlineError>{error}</InlineError>
  </li>;
}

/** Mounted only in a local project's drawer. Folder paths always stay on this computer. */
export function WatchedFolders({ projectId, projectName, header, compact, notice }: {
  projectId: string; projectName: string; header: HTMLElement; compact: boolean; notice: string;
}) {
  const route = `/projects/${encodeURIComponent(projectId)}/watched-folders`;
  const [folders, setFolders] = useState<WatchedFolder[]>([]);
  const [revision, setRevision] = useState(0);
  const [readError, setReadError] = useState("");
  const [pickerError, setPickerError] = useState("");
  const [picking, setPicking] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);
  const refresh = () => setRevision(n => n + 1);

  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<{ projectId: string }>).detail?.projectId === projectId) refresh();
    };
    window.addEventListener("scarlet:watched-folders", changed);
    window.addEventListener("scarlet:reconnected", refresh);
    return () => {
      window.removeEventListener("scarlet:watched-folders", changed);
      window.removeEventListener("scarlet:reconnected", refresh);
    };
  }, [projectId]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void localRequest<{ folders: WatchedFolder[] }>("GET", route, undefined, { signal, cache: "no-store" }).then(next => {
      if (signal.aborted) return;
      if (!Array.isArray(next?.folders)) throw new Error("Couldn’t read watched folders.");
      setFolders(next.folders);
      setReadError("");
    }).catch(e => { if (!signal.aborted) setReadError(errorMessage(e)); });
    return () => controller.abort();
  }, [route, revision]);

  const choose = async () => {
    setPickerError("");
    setPicking(true);
    try { setFolder(await desktop.pickFolder("Choose a folder to watch")); }
    catch (e) { setPickerError(errorMessage(e)); }
    finally { setPicking(false); }
  };
  const start = async () => {
    const { watch } = await trackSave(localRequest<{ watch: WatchedFolder }>("POST", route, { folder }));
    setFolders(list => list.some(item => item.id === watch.id) ? list : [...list, watch]);
    refresh();
  };
  const stop = async (id: string) => {
    await trackSave(localRequest("DELETE", route + "/" + encodeURIComponent(id)));
    setFolders(list => list.filter(item => item.id !== id));
    refresh();
  };

  return <>
    {createPortal(<TipButton className={compact ? "btn-icon" : "btn-quiet"} disabled={picking} onClick={() => void choose()}
      tip="Watch a folder for new media" aria-label="Watch folder">
      <Icon name="watch-folder" size={compact ? 17 : 16} />{!compact && "Watch folder"}
    </TipButton>, header)}
    {folders.length > 0 && <section aria-label="Watched folders" className="mb-3 border-b border-seam pb-1.5 text-[12px] [overflow-wrap:anywhere]">
      <h3 className="text-[11.5px] font-medium text-dim">Watched folders</h3>
      <ul className="divide-y divide-seam">{folders.map(watch =>
        <FolderRow key={watch.id} watch={watch} onStop={() => stop(watch.id)} />)}</ul>
    </section>}
    <InlineError>{pickerError}</InlineError>
    {readError && <InlineError>{readError} <button type="button" className="simple-link" onClick={refresh}>Retry</button></InlineError>}
    {folder && <ConfirmDialog open title="Watch this folder?" confirmLabel="Start watching" onClose={() => setFolder(null)} onConfirm={start}
      body={<div className="space-y-3">
        <code dir="ltr" className="block select-text whitespace-pre-wrap text-fg">{visibleName(folder)}</code>
        <p>Scarlet will add new media from this folder to <bdi className="font-medium text-fg">{visibleName(projectName)}</bdi> when each file finishes copying. Existing files and subfolders are ignored.</p>
        <p>Scarlet checks again when it reopens. Stopping the watch keeps files already added to the project.</p>
        {notice && <p>{notice}</p>}
      </div>} />}
  </>;
}
