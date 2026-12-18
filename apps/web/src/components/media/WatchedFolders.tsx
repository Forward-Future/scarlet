import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { WatchedFolder } from "@scarlet/shared";
import { MediaFolderPath } from "@scarlet/timeline";
import { errorMessage, localRequest } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { trackSave } from "../../lib/pendingSaves";
import { fileBaseName, visibleName } from "../../lib/fileName";
import { ConfirmDialog, Icon, InlineError } from "../ui/primitives";
import { TipButton } from "../ui/TipButton";

function FolderRow({ watch, onStop, onOpenFolder }: { watch: WatchedFolder; onOpenFolder?(path: string): void; onStop(): Promise<void> }) {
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
        <summary className="fold text-muted hover:text-fg" title="Show folder and recent imports">
          <Icon name="chevron" size={12} />
          <span className="min-w-0">
            <bdi className="font-medium text-fg">{visibleName(watch.name)}</bdi>
            {watch.results.length > 0 ? <>
              {" · Recent imports · "}{watch.results.length - failed} added
              {failed > 0 && <span className="text-warn"> · {failed} failed</span>}
            </> : !watch.error && " · Waiting for new files"}
          </span>
        </summary>
        {watch.recursive && <p className="mt-1 text-muted">Includes subfolders</p>}
        {watch.mediaFolder && onOpenFolder && <button className="simple-link" type="button" onClick={() => onOpenFolder(watch.mediaFolder!)}>Open {visibleName(watch.mediaFolder)}</button>}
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
export function WatchedFolders({ projectId, projectName, header, compact, notice, currentFolder = "", sourceFolder, onOpenFolder }: {
  currentFolder?: string; sourceFolder?: string; onOpenFolder?(path: string): void;
  projectId: string; projectName: string; header: HTMLElement; compact: boolean; notice: string;
}) {
  const route = `/projects/${encodeURIComponent(projectId)}/watched-folders`;
  const [folders, setFolders] = useState<WatchedFolder[]>([]);
  const [revision, setRevision] = useState(0);
  const [readError, setReadError] = useState("");
  const [pickerError, setPickerError] = useState("");
  const [picking, setPicking] = useState(false);
  const [selection, setSelection] = useState<{ paths: string[]; multiple: boolean }>();
  const [recursive, setRecursive] = useState(false);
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
    try {
      const paths = sourceFolder ? [sourceFolder] : await desktop.pickFolders("Choose folders to watch");
      if (paths?.length) {
        setSelection({ paths, multiple: paths.length > 1 });
        setRecursive(false);
      }
    }
    catch (e) { setPickerError(errorMessage(e)); }
    finally { setPicking(false); }
  };
  const start = async () => {
    if (!selection) return;
    for (const [index, folder] of selection.paths.entries()) {
      // Media can't show every folder's name: a slash typed in Finder is a colon on disk.
      const name = fileBaseName(folder);
      const nested = (selection.multiple || (!currentFolder && recursive)) && MediaFolderPath.safeParse(name).success;
      const mediaFolder = [currentFolder, nested ? name : ""].filter(Boolean).join("/");
      try {
        const { watch } = await trackSave(localRequest<{ watch: WatchedFolder }>("POST", route, {
          folder, ...(recursive && { recursive }), ...(mediaFolder && { mediaFolder }),
        }));
        setFolders(list => list.some(item => item.id === watch.id) ? list : [...list, watch]);
      } catch (e) {
        setSelection({ ...selection, paths: selection.paths.slice(index) });
        throw e;
      }
    }
    refresh();
  };
  const stop = async (id: string) => {
    await trackSave(localRequest("DELETE", route + "/" + encodeURIComponent(id)));
    setFolders(list => list.filter(item => item.id !== id));
    refresh();
  };

  const visible = currentFolder ? folders.filter(watch => watch.mediaFolder === currentFolder) : folders;
  const label = sourceFolder ? "Watch this folder" : "Watch folder";
  // A watched folder is kept in the disk's own spelling, where an accent can be written another way.
  const watched = !!sourceFolder && visible.some(watch => watch.folder?.normalize() === sourceFolder.normalize());
  return <>
    {!watched && createPortal(
      <TipButton className={compact ? "btn-icon" : "btn-quiet"} disabled={picking} onClick={() => void choose()}
        tip={sourceFolder ? "Watch this folder for new media" : "Watch a folder for new media"} aria-label={label}>
        <Icon name="watch-folder" size={compact ? 17 : 16} />{!compact && label}
      </TipButton>, header)}
    {visible.length > 0 && <section aria-label="Watched folders" className="mb-3 border-b border-seam pb-1.5 text-[12px] [overflow-wrap:anywhere]">
      <h3 className="eyebrow">Watched folders</h3>
      <ul className="divide-y divide-seam">{visible.map(watch =>
        <FolderRow key={watch.id} watch={watch} onOpenFolder={currentFolder ? undefined : onOpenFolder} onStop={() => stop(watch.id)} />)}</ul>
    </section>}
    <InlineError>{pickerError}</InlineError>
    {readError && <InlineError>{readError} <button type="button" className="simple-link" onClick={refresh}>Retry</button></InlineError>}
    {selection && <ConfirmDialog open title={selection.paths.length === 1 ? "Watch this folder?" : "Watch these folders?"}
      confirmLabel="Start watching" onClose={() => setSelection(undefined)} onConfirm={start}
      body={<div className="space-y-3">
        <div className="max-h-32 overflow-auto">{selection.paths.map(path =>
          <code key={path} dir="ltr" className="block select-text whitespace-pre-wrap text-fg">{visibleName(path)}</code>)}</div>
        <p>Scarlet will add new media to <bdi className="font-medium text-fg">{visibleName(currentFolder || projectName)}</bdi> once it finishes copying. Existing files are ignored.</p>
        <label className="flex items-center gap-2 text-fg"><input type="checkbox" checked={recursive}
          onChange={e => setRecursive(e.target.checked)} /> Include subfolders</label>
        {notice && <p>{notice}</p>}
      </div>} />}
  </>;
}
